import { BadRequestException, Body, Controller, Get, HttpException, HttpStatus, NotFoundException, Param, Post, Query, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import { getEnv, brandFromOrigin } from "@conversia/config";
import {
  AUTO_RECARGA_DEFAULTS,
  CREDITOS_POR_CONVERSACION_POR_DEFECTO,
  RECARGAS_POR_DEFECTO,
  bonoDePacks,
  createAIRouter,
  fetchWebPageText,
  textoDeConsentimiento,
  topeMensualPorDefecto,
} from "@conversia/agents";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { informarHitoSinCuenta } from "../common/funnel-capi";
import { RateLimitService } from "../common/rate-limit";
import { emitirHuella, evaluarBorrador, idDeHuellaValida } from "./antiabuso-generador";
import { INDUSTRIES } from "../common/industries";
import { packUnitForBrand } from "../billing/pack-unit";
import { recargaDeUnPlan } from "../billing/recarga-del-plan";
import { PaymentSettingsService } from "../billing/payment-settings.service";
import { createPaymentProvider } from "../billing/payment-provider";
import { PLANES_CREDITOS } from "../billing/plan-prepago";
import { CLAVE_MARKETING_META, claveMarketingMetaDeMarca, configMarketingMetaDeMarca } from "@conversia/types";
import {
  enmascararCorreo,
  nuevoTokenDeCompra,
  ordenDeCompra,
  vencimientoDeLaCompra,
} from "./compra-previa";

/**
 * ¿Este negocio tiene mini-sitio VISIBLE para cualquiera? Es la única puerta que separa los datos
 * de una organización de internet, así que vive en una función y NO repetida en cada ruta: el
 * día que alguien agregue otra ruta pública del mini-sitio y copie mal la condición, publica sin
 * querer el negocio de un cliente. El logo entra por acá igual que la página.
 */
export function miniSitioPublicado(org: { brand?: string | null; settings?: unknown } | null): boolean {
  if (!org || org.brand !== "conversia") return false;
  const ms = (((org.settings ?? {}) as Record<string, unknown>).miniSite ?? {}) as Record<string, unknown>;
  return ms.enabled === true;
}

/**
 * API PÚBLICA para la web (www.tubot.cl). Sin auth. Precios públicos + captura de
 * solicitudes de demo (CRM de prospectos). Nunca expone datos internos.
 */
@Controller("public")
export class PublicController {
  constructor(
    private prisma: PrismaService,
    private rateLimit: RateLimitService,
    private paymentSettings: PaymentSettingsService,
    private queues: QueueService,
  ) {}

  /**
   * v3 (§6.1) — PAGAR SIN TENER CUENTA.
   *
   * El visitante elige un plan en `/precios` —o recibe el enlace del bot vendedor por WhatsApp—,
   * paga, y crea la cuenta después con el token que le llega por correo. Antes de esto, TODOS los
   * caminos de pago exigían un JWT de tenant: había que registrarse para poder pagar, y el
   * registro es exactamente donde se cae la mitad de la gente que venía de un anuncio.
   *
   * Lo que se guarda acá es una INTENCIÓN de compra, no una cuenta: `pending_purchases` nace
   * antes del tenant y por eso no entra en RLS (ver el comentario del modelo). No se acredita
   * nada hasta que la persona se registra, y entonces se acredita por el MISMO camino que un pago
   * normal: un segundo camino de acreditación es un segundo lugar donde se puede regalar saldo.
   *
   * Antiabuso en dos ejes porque son dos abusos distintos: por IP (alguien generando órdenes en
   * masa) y por CORREO (alguien reintentando cien veces con el mismo mail, que además le llena la
   * bandeja de correos nuestros).
   */
  @Post("checkout")
  async checkoutPublico(@Body() body: unknown, @Req() req: Request) {
    const parsed = z
      .object({
        planCode: z.string().min(1).max(60),
        email: z.string().email().max(160),
        phone: z.string().max(30).optional(),
        businessName: z.string().max(120).optional(),
        vertical: z.string().max(60).optional(),
        // La casilla de recarga automática, igual que en el checkout del panel: OPCIONAL y sin
        // default. No enviarla NO es consentir.
        autoRecharge: z.object({ enabled: z.boolean(), consentTextVersion: z.string().max(40).optional() }).optional(),
        // Atribución (M1): de qué anuncio o conversación viene.
        ref: z.string().max(120).optional(),
        fbclid: z.string().max(255).optional(),
        // M1 — el `fbc` ya armado por el navegador, con el timestamp del clic.
        fbc: z.string().max(255).optional(),
        // M1 — `event_id` del `InitiateCheckout`, para deduplicar con el evento del navegador.
        eventId: z.string().trim().max(80).optional(),
        ctwaClid: z.string().max(255).optional(),
        utm: z.record(z.string().max(200)).optional(),
      })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Necesitamos tu correo y el plan que quieres contratar.");
    const d = parsed.data;
    const correo = d.email.trim().toLowerCase();

    const porIp = await this.rateLimit.custom(`rl:precompra:ip:${this.ipHash(req)}`, 5, 3600);
    if (!porIp.allowed) throw new HttpException("Abriste varios pagos seguidos. Intenta de nuevo en un rato.", HttpStatus.TOO_MANY_REQUESTS);
    const porCorreo = await this.rateLimit.custom(`rl:precompra:mail:${createHash("sha256").update(correo).digest("hex").slice(0, 32)}`, 5, 3600);
    if (!porCorreo.allowed) throw new HttpException("Ya abrimos varios pagos con ese correo. Revisa tu bandeja o intenta más tarde.", HttpStatus.TOO_MANY_REQUESTS);

    // SOLO los tres planes de Créditos IA, activos y públicos. Sin esta guarda, un `planCode`
    // escrito a mano dejaría pagar el plan de la prueba (costo 0, que activaría una cuenta sin
    // pago) o un plan retirado del catálogo.
    if (!(PLANES_CREDITOS as readonly string[]).includes(d.planCode)) {
      throw new BadRequestException("Ese plan no está disponible. Elige uno de los planes de la página de precios.");
    }
    const plan = await this.prisma.admin.plan.findFirst({
      where: { code: d.planCode, active: true, isPublic: true, brand: "conversia" },
      select: { code: true, name: true, priceClp: true, periodDays: true, features: true },
    });
    if (!plan || Number(plan.priceClp) <= 0) {
      throw new BadRequestException("Ese plan no está disponible. Elige uno de los planes de la página de precios.");
    }

    const amount = Math.round(Number(plan.priceClp));
    const token = nuevoTokenDeCompra();
    const commerceOrder = ordenDeCompra(token);
    const recarga = await recargaDeUnPlan(plan.code, "conversia").catch(() => null);

    const settings = await this.paymentSettings.get();
    const provider = createPaymentProvider(settings, "CLP");
    const web = getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL;
    const session = await provider.createCheckout({
      // Vacío A PROPÓSITO: no hay organización todavía, y el webhook distingue por eso.
      organizationId: "",
      planCode: plan.code,
      amount,
      currency: "CLP",
      email: correo,
      interval: "monthly",
      commerceOrder,
      subject: `Conversia · Plan ${plan.name}`,
      metadata: { pendingPurchaseToken: token },
      // Flow mostraba el token y el plan debajo del monto. El webhook la encuentra por la orden.
      sinDatosEnLaPagina: true,
      successUrl: `${web}/gracias?purchase=${token}`,
      cancelUrl: `${web}/precios?pago=cancelado`,
    });

    await this.prisma.admin.pendingPurchase.create({
      data: {
        token,
        planCode: plan.code,
        amountClp: amount,
        email: correo,
        phone: d.phone?.trim() || null,
        businessName: d.businessName?.trim() || null,
        vertical: d.vertical?.trim() || null,
        autoRecharge: d.autoRecharge?.enabled === true,
        // El texto que se le mostró, para que al registrarse se guarde lo que aceptó y no una
        // redacción nueva. Si no hay recarga sembrada para el plan, no hay nada que consentir.
        consentText: d.autoRecharge?.enabled === true && recarga ? this.textoDeConsentimientoDelPlan(recarga) : null,
        ref: d.ref ?? null,
        fbclid: d.fbclid ?? null,
        fbc: d.fbc ?? null,
        browserEventId: d.eventId ?? null,
        ctwaClid: d.ctwaClid ?? null,
        utm: d.utm ?? undefined,
        provider: session.provider,
        providerSessionId: session.id,
        commerceOrder,
        status: "PENDING",
        expiresAt: vencimientoDeLaCompra(),
      },
    });

    return { url: session.url, token, amountClp: amount, planCode: plan.code, mock: session.provider === "mock" };
  }

  /**
   * v3 — ESTADO DE UNA COMPRA, por token. Lo usa la página de gracias.
   *
   * Devuelve lo mínimo: el estado, el plan, el monto y el correo ENMASCARADO. El token viaja en
   * una URL que puede quedar en el historial del navegador, en un correo reenviado o en el
   * registro de un proxy, así que esta respuesta no puede servirle a un tercero para averiguar
   * el correo de quien compró.
   */
  @Get("checkout/:token")
  async estadoDeCompraPublica(@Param("token") token: string) {
    const t = String(token ?? "").trim();
    // Se exige la forma del token antes de ir a la base: así una ruta sondeada con basura no
    // genera consultas.
    if (!/^[0-9a-f]{64}$/.test(t)) throw new NotFoundException("Compra no encontrada");
    const c = await this.prisma.admin.pendingPurchase.findUnique({
      where: { token: t },
      select: { status: true, planCode: true, amountClp: true, email: true, paidAt: true, expiresAt: true },
    });
    if (!c) throw new NotFoundException("Compra no encontrada");
    const plan = await this.prisma.admin.plan.findUnique({ where: { code: c.planCode }, select: { name: true, periodDays: true } });
    return {
      status: c.status,
      planCode: c.planCode,
      planName: plan?.name ?? c.planCode,
      diasDelPeriodo: plan?.periodDays ?? null,
      amountClp: c.amountClp,
      email: enmascararCorreo(c.email),
      paidAt: c.paidAt?.toISOString() ?? null,
      expiresAt: c.expiresAt.toISOString(),
    };
  }

  /** El texto de la casilla, con el mismo generador que usa el panel. */
  private textoDeConsentimientoDelPlan(recarga: { credits: number; priceClp: number }): string {
    return textoDeConsentimiento({
      recarga,
      topeClp: topeMensualPorDefecto(recarga.priceClp),
      umbralCreditos: AUTO_RECARGA_DEFAULTS.umbralCreditos,
      recargasDelTope: RECARGAS_POR_DEFECTO,
    });
  }

  /**
   * M1 — CONFIGURACIÓN DE MEDICIÓN para el navegador. Pública y SIN el token.
   *
   * Devuelve solo lo que el Pixel necesita: su id. El token de CAPI es del servidor y no sale de
   * acá ni enmascarado — un endpoint público que lo devolviera lo pondría en el HTML, en la
   * consola del navegador y en la caché de cualquier proxy.
   *
   * `enabled` refleja el interruptor del panel: con la medición apagada, la página no carga el
   * Pixel en absoluto. Es lo que hace que apagar la medición sea de verdad apagarla y no solo
   * dejar de contar.
   */
  @Get("marketing-config")
  async marketingConfig(@Req() req: Request) {
    // L2 — el Pixel de la marca de la web que pregunta (por el Origin), con la clave de antes de respaldo.
    const marca = brandFromOrigin(typeof req.headers.origin === "string" ? req.headers.origin : undefined);
    const filas = await this.prisma.admin.platformSetting
      .findMany({ where: { key: { in: [claveMarketingMetaDeMarca(marca), CLAVE_MARKETING_META] } } })
      .catch(() => [] as Array<{ key: string; value: unknown }>);
    const c = configMarketingMetaDeMarca(filas, marca);
    return {
      /** `null` = no hay Pixel configurado: la página no carga nada. */
      pixelId: c.enabled ? c.pixelId : null,
      enabled: c.enabled && !!c.pixelId,
    };
  }

  @Get("plans")
  async plans(@Query("brand") brand?: string) {
    // Precios SIEMPRE acotados por marca (default tubot = comportamiento previo de
    // www.tubot.cl). Sin esto, el plan V2 público de conversia se filtraría a la web de
    // TuBot. conversia-web pide ?brand=conversia.
    const b = (brand ?? "tubot").toLowerCase();
    const plans = await this.prisma.admin.plan.findMany({
      where: { isPublic: true, active: true, brand: b },
      orderBy: { order: "asc" },
    });
    // v3 — LA RECARGA DE CADA PLAN VIAJA DENTRO DEL PLAN. La página de precios tiene que poder
    // decir «1.200 créditos para 3 meses, y si se te acaban antes la recarga de 400 te sale
    // $24.990» en la misma tarjeta, y el precio de esa recarga depende del plan. Mandarla
    // aparte obligaba a la web a cruzar dos listas por su cuenta, que es como una tarjeta
    // termina mostrando el precio de la recarga de otro plan.
    const recargas = await this.prisma.admin.messagePackage.findMany({
      where: { active: true, brand: b, type: "credit", planCode: { in: plans.map((x) => x.code) } },
      select: { code: true, name: true, credits: true, priceClp: true, priceUsd: true, planCode: true },
    });
    const recargaDelPlan = new Map(recargas.filter((r) => r.planCode).map((r) => [r.planCode as string, r]));
    return plans.map((p) => {
      const r = recargaDelPlan.get(p.code);
      return {
        code: p.code,
        name: p.name,
        priceClp: Number(p.priceClp),
        priceUsd: Number(p.priceUsd),
        interval: p.interval,
        /** Días que dura el período: 30, 60 o 90. De acá sale «cuánto dura lo que pagué». */
        periodDays: p.periodDays,
        /** ¿Es el plan que la página destaca? Lo decide el dato, no la web. */
        highlight: p.highlight,
        order: p.order,
        limits: (p.limits ?? {}) as Record<string, number>,
        features: (p.features ?? {}) as Record<string, unknown>,
        recarga: r
          ? { code: r.code, name: r.name, credits: r.credits, priceClp: Number(r.priceClp), priceUsd: Number(r.priceUsd) }
          : null,
        /**
         * v3 — EL TEXTO DE LA CASILLA de recarga automática, para el checkout público.
         *
         * Lo redacta el servidor y la página lo muestra tal cual. Es el mismo texto que se
         * guarda al aceptar, así que lo mostrado y lo guardado no pueden decir montos
         * distintos — y ante un reclamo vale lo que se mostró. `conversia-web` además no
         * depende de los paquetes internos (para no arrastrar el catálogo al navegador), así
         * que compartir el generador por código no era opción.
         */
        consentTexto: r
          ? textoDeConsentimiento({
              recarga: { credits: r.credits, priceClp: Number(r.priceClp) },
              topeClp: topeMensualPorDefecto(Number(r.priceClp)),
              umbralCreditos: AUTO_RECARGA_DEFAULTS.umbralCreditos,
              recargasDelTope: RECARGAS_POR_DEFECTO,
            })
          : null,
      };
    });
  }

  /**
   * V2-9 — packs de CONVERSACIONES públicos de una marca (modelo por conversación).
   * Acotado por marca (default conversia). Solo activos. Para la sección "recargas/packs"
   * de la web de precios V2.
   */
  @Get("conversation-packs")
  async conversationPacks(@Query("brand") brand?: string) {
    const b = (brand ?? "conversia").toLowerCase();
    // CRE 2 — la web pública muestra los packs del catálogo que está ACTIVO: créditos si el
    // dueño ya encendió ese modelo, conversaciones si no. `unit` viaja en la respuesta para
    // que la página sepa cómo nombrarlos (y si decir "IVA incluido").
    const unit = await packUnitForBrand(b);
    const packs = await this.prisma.admin.messagePackage.findMany({
      where: { active: true, brand: b, type: unit },
      orderBy: { order: "asc" },
    });
    // CRE 3 — `creditosPorConversacion` viaja con los packs para que la página de precios
    // pueda mostrar la equivalencia ("1.000 créditos ≈ 111 conversaciones") SIN hardcodear
    // el promedio en el navegador. El número lo manda el servidor, que es el mismo que usa
    // el estimador del panel: así la promesa de la landing y lo que el cliente ve adentro no
    // se contradicen. (Y evita arrastrar `@conversia/agents` al bundle del cliente.)
    // §1 — el BONO viaja calculado desde el precio y los créditos, nunca guardado: un bono
    // en una columna aparte se desincroniza del precio en la primera edición del super admin,
    // y entonces la página de precios promete un extra que el pack no da. La referencia es la
    // recarga básica, que en este listado es el pack más barato (`order` asc, precio asc).
    // v3 (30-nov-2026) — EL BONO YA NO EXISTE EN CRÉDITOS, y dejarlo era peor que quitarlo.
    // Los packs de volumen se eliminaron: lo que queda son las TRES recargas, todas de 400
    // créditos, a distinto precio según el plan. `bonoDePacks` toma como referencia el primer
    // pack de la lista (viene por `order`), y con las recargas el orden por `order` ya NO
    // coincide con el de precio: la del trimestral es la última y la más barata. Así que le
    // habría calculado al trimestral un «+40% de créditos extra» que no da — los 400 créditos
    // son los mismos, lo que cambia es lo que cuestan. Una página de precios prometiendo un
    // extra inexistente es exactamente lo que el bono calculado venía a evitar.
    //
    // En la unidad vieja (conversaciones) el bono sigue como estaba.
    const bonos = unit === "credit" ? [] : bonoDePacks(packs.map((p) => ({ credits: p.credits, priceClp: Number(p.priceClp) })));
    return packs.map((p, i) => ({
      code: p.code,
      name: p.name,
      credits: p.credits,
      priceClp: Number(p.priceClp),
      priceUsd: Number(p.priceUsd),
      order: p.order,
      unit,
      /** v3 — a qué plan pertenece esta recarga. `null` en los packs legados. */
      planCode: p.planCode ?? null,
      ...(unit === "credit" ? {} : { bonoPct: bonos[i] }),
      creditosPorConversacion: CREDITOS_POR_CONVERSACION_POR_DEFECTO,
    }));
  }

  /**
   * Rubros disponibles en el REGISTRO público (catálogo CONVERSIA_RUBROS.md): SOLO los
   * de ola 1 con status active. El Super Admin activa los demás por dato (wave/status),
   * sin deploy, y aquí aparecen solos. Devuelve la mayor versión activa por key.
   */
  @Get("verticals")
  async verticals() {
    const rows = await this.prisma.admin.verticalTemplate.findMany({
      where: { active: true, status: "active", wave: 1 },
      orderBy: [{ key: "asc" }, { version: "desc" }],
    });
    const seen = new Set<string>();
    const out: { key: string; name: string; emoji: string; tagline: string; variant: string }[] = [];
    for (const r of rows) {
      if (seen.has(r.key)) continue; // nos quedamos con la mayor versión (orderBy desc)
      seen.add(r.key);
      const ui = (((r.definition ?? {}) as Record<string, any>).ui ?? {}) as { emoji?: string; tagline?: string };
      out.push({ key: r.key, name: r.name, emoji: ui.emoji ?? "✨", tagline: ui.tagline ?? "", variant: r.variant });
    }
    return out;
  }

  /**
   * BLOQUE A — config pública del SDK de Meta (Embedded Signup) POR MARCA. Sirve
   * appId + config_id + versión para que /canales lance el popup sin hardcodear nada en
   * el build (corregible sin redeploy). Son valores PÚBLICOS (viven en el browser); el
   * secreto de la app jamás se expone. La marca se resuelve por ?brand= o por Origin.
   */
  @Get("meta-config")
  metaConfig(@Query("brand") brand: string | undefined, @Query("mode") mode: string | undefined, @Req() req: Request) {
    const env = getEnv();
    const b = (brand ?? brandFromOrigin(req.headers.origin as string | undefined)).toLowerCase();
    // mode=coexistence → config del onboarding de la app WhatsApp Business (conectar el
    // número que ya se usa). Cualquier otro valor = Embedded Signup normal (número dedicado).
    const coex = (mode ?? "").toLowerCase() === "coexistence";
    const esConfigId = b === "conversia" ? env.META_ES_CONFIG_ID_CONVERSIA || env.META_CONFIG_ID : env.META_CONFIG_ID;
    /**
     * UNA SOLA config de inicio de sesión por marca para los DOS caminos (11-nov-2026).
     *
     * Había una `config_id` aparte solo para coexistencia en la marca conversia, y Meta
     * confirmó que es la MISMA configuración para los dos flujos: lo único que cambia es el
     * `featureType`. TuBot —que viene funcionando en producción— siempre usó una sola, y
     * conversia era la única con dos; un diálogo lanzado con una config que no corresponde
     * al flujo termina en la pantalla de configuración de Meta en vez de en "Finalizar".
     *
     * Por eso esto NO es un `||` con escape: dos configs es el estado que rompe, y dejar la
     * puerta abierta es dejar que vuelva a pasar. Si algún día Meta exige separarlas, se
     * agrega de nuevo A PROPÓSITO y con su motivo escrito acá.
     */
    const configId = esConfigId;
    const featureType = coex ? env.META_ES_COEX_FEATURE_TYPE : env.META_ES_FEATURE_TYPE;
    // Versión del "registro insertado": v4 (vigente) o v5 (GA futuro). La flag está APAGADA por
    // defecto; al encenderla por marca conversia, el front arma los extras del FB.login en v5
    // (sin featureType, sessionInfoVersion 5). Ver META_ES_V5_ENABLED_CONVERSIA.
    const esVersion = b === "conversia" && env.META_ES_V5_ENABLED_CONVERSIA ? "v5" : "v4";
    return {
      brand: b,
      mode: coex ? "coexistence" : "embedded_signup",
      appId: env.META_APP_ID,
      configId,
      graphVersion: env.META_GRAPH_VERSION,
      featureType,
      esVersion,
      // true si la marca ya tiene config → el front habilita el botón "Conectar".
      ready: Boolean(env.META_APP_ID && configId),
      /**
       * C1 — ¿Meta aprobó ya la App Review de mensajería? Mientras sea false, Instagram y
       * Messenger solo reciben DM de cuentas con rol en la app, y la UI lo dice en vez de
       * prometer lo que Meta todavía no entrega.
       */
      messagingReviewApproved: env.META_MESSAGING_REVIEW_APPROVED === true,
    };
  }

  /**
   * PELDAÑO 3 — mini-sitio público del negocio (conversia.cl/n/<slug>): para el cliente
   * SIN página web. Datos PÚBLICOS armados solos (nombre, rubro, servicios activos con
   * precio, horarios, botón de WhatsApp al número conectado, contacto). Sin auth. Expone
   * SOLO lo que el dueño publicó (miniSite.enabled) y NADA del CRM. Gateado a marca conversia.
   */
  @Get("n/:slug")
  async miniSite(@Param("slug") slug: string) {
    const admin = this.prisma.admin;
    const org = await admin.organization.findUnique({
      where: { slug },
      select: { id: true, name: true, brand: true, settings: true },
    });
    const settings = (org?.settings ?? {}) as Record<string, any>;
    const ms = (settings.miniSite ?? {}) as Record<string, any>;
    // 404 si no existe, no es de Conversia, o el dueño no la publicó.
    if (!org || !miniSitioPublicado(org)) {
      throw new NotFoundException("Esta página no existe o no está publicada.");
    }
    const general = (settings.general ?? {}) as Record<string, any>;
    const rubro = INDUSTRIES.find((i) => i.code === general.industry)?.label ?? null;

    // Número de WhatsApp: override del mini-sitio o el número conectado (primero activo).
    let waNumber: string | null = ms.whatsapp ? String(ms.whatsapp) : null;
    if (!waNumber) {
      const num = await admin.whatsappPhoneNumber.findFirst({ where: { organizationId: org.id, status: "active" }, select: { displayPhone: true } }).catch(() => null);
      waNumber = num?.displayPhone ?? null;
    }
    const waDigits = waNumber ? waNumber.replace(/\D/g, "") : null;
    const waLink = waDigits ? `https://wa.me/${waDigits}${ms.waText ? `?text=${encodeURIComponent(String(ms.waText))}` : ""}` : null;

    // Servicios activos (público). Jamás contactos/conversaciones/datos del CRM.
    let services: { name: string; price: number | null; currency: string; description: string | null }[] = [];
    if (ms.showServices !== false) {
      const rows = await admin.service
        .findMany({ where: { organizationId: org.id, active: true }, select: { name: true, price: true, currency: true, description: true }, orderBy: { name: "asc" }, take: 60 })
        .catch(() => []);
      services = rows.map((r) => ({ name: r.name, price: r.price != null ? Number(r.price) : null, currency: r.currency, description: r.description ?? null }));
    }

    // ¿Hay logo que mostrar? Se responde SOLO el sí/no: los bytes van por su propia ruta, para
    // no inflar este JSON (que es cacheable y lo pide cada visita) con una imagen en base64.
    // `content` no se selecciona acá — la regla del repo es que esa columna se lee únicamente
    // en el endpoint que sirve la imagen.
    const logo = await admin.file
      .findFirst({ where: { organizationId: org.id, key: `${org.id}/branding/logo` }, select: { id: true } })
      .catch(() => null);

    // Pixel del negocio (opcional). Es dato PÚBLICO —cualquier sitio que use un Pixel lo lleva
    // en su HTML— y es lo ÚNICO de la medición que sale por acá: el token del conjunto de datos
    // jamás deja el servidor, y el dataset del servidor tampoco se publica.
    const medicion = await admin.metaEventMapping
      .findUnique({ where: { organizationId: org.id }, select: { pixelId: true } })
      .catch(() => null);

    return {
      slug,
      name: org.name,
      rubro,
      logo: Boolean(logo),
      tagline: ms.tagline ? String(ms.tagline) : null,
      about: ms.about ? String(ms.about) : null,
      whatsapp: waLink ? { number: waNumber, link: waLink } : null,
      services,
      hours: ms.hours ? String(ms.hours) : null,
      contact: {
        address: ms.address ? String(ms.address) : null,
        instagram: ms.instagram ? String(ms.instagram) : null,
        email: general.contactEmail ? String(general.contactEmail) : null,
        phone: ms.whatsapp ? null : general.contactPhone ? String(general.contactPhone) : null,
      },
      accent: general.accent ? String(general.accent) : null,
      pixelId: medicion?.pixelId ?? null,
    };
  }

  /**
   * Logo del negocio para su mini-sitio público. Sin auth, igual que la página — y con EXACTAMENTE
   * la misma puerta (`miniSitioPublicado`): si el dueño no publicó, esto es un 404. Servir el logo
   * de un sitio despublicado filtraría la marca de un cliente que todavía no salió al aire.
   *
   * Los bytes viven en `files.content` (base64). La consulta va SIEMPRE acotada por
   * `organizationId` además de por la clave: la clave la arma el servidor, pero el día que eso
   * cambie, el filtro por organización es lo que impide servir el archivo de otro tenant.
   */
  @Get("n/:slug/logo")
  async miniSiteLogo(@Param("slug") slug: string, @Res() res: Response) {
    const admin = this.prisma.admin;
    const org = await admin.organization.findUnique({ where: { slug }, select: { id: true, brand: true, settings: true } });
    if (!org || !miniSitioPublicado(org)) {
      res.status(404).json({ message: "Esta página no existe o no está publicada." });
      return;
    }
    const file = await admin.file
      .findFirst({ where: { organizationId: org.id, key: `${org.id}/branding/logo` }, select: { mime: true, content: true } })
      .catch(() => null);
    if (!file?.content) {
      res.status(404).json({ message: "Sin logo" });
      return;
    }
    res.setHeader("content-type", file.mime ?? "image/png");
    // Pública y cacheable: es una imagen de una página pública. El `serveImage` del panel usa
    // `private` porque ahí la misma ruta devuelve cosas distintas según quién pregunte.
    res.setHeader("cache-control", "public, max-age=300, stale-while-revalidate=86400");
    // LA PÁGINA QUE LA MUESTRA VIVE EN OTRO SITIO (conversia.cl; la API, en su propio dominio).
    // Helmet pone `Cross-Origin-Resource-Policy: same-site` a TODA la API, y con eso el navegador
    // bloqueaba el `<img>` (ERR_BLOCKED_BY_RESPONSE.NotSameSite): el logo de CADA mini-sitio
    // publicado salía roto en producción. Lo encontró la revisión prelanzamiento (7-dic-2026).
    // Solo esta imagen —pública, de una página que el dueño publicó— se abre a otros sitios.
    res.setHeader("cross-origin-resource-policy", "cross-origin");
    res.send(Buffer.from(file.content, "base64"));
  }

  /** Solicitud de demo desde la web ("Empezar"/"Solicitar demo"). Rate-limited. */
  @Post("demo-request")
  async demoRequest(@Body() body: unknown) {
    const parsed = z
      .object({
        name: z.string().min(2).max(80),
        email: z.string().email().max(200),
        company: z.string().max(120).optional(),
        phone: z.string().max(40).optional(),
        planInterest: z.string().max(40).optional(),
      })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Revisa los datos: nombre y email válidos son obligatorios.");
    const rl = await this.rateLimit.custom(`rl:demo:${parsed.data.email.toLowerCase()}`, 5, 3600);
    if (!rl.allowed) throw new HttpException("Demasiadas solicitudes. Intenta más tarde.", HttpStatus.TOO_MANY_REQUESTS);
    await this.prisma.admin.demoLead.create({
      data: {
        name: parsed.data.name,
        email: parsed.data.email,
        company: parsed.data.company,
        phone: parsed.data.phone,
        planInterest: parsed.data.planInterest,
        status: "NEW",
      },
    });
    return { ok: true };
  }

  // ============================ V2-3 — GENERADOR /crear ============================
  // Producto en la portada: el visitante crea su bot (rubro + nombre + web/IG opcional),
  // lo PRUEBA en un simulador, y se registra para GUARDARLO. Sin cuenta. Draft efímero (72h).

  private ipHash(req: Request): string {
    // §3.7 — IP real del cliente vía `req.ip` (Express la deriva con `trust proxy`, ver main.ts).
    // Leer a mano el primer valor de X-Forwarded-For la hacía FALSIFICABLE: el cliente mandaba
    // la cabecera a su antojo y se saltaba el antiabuso por IP de /crear (máx 3 drafts/hora).
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    return createHash("sha256").update(ip).digest("hex").slice(0, 32);
  }

  /** Resuelve el paquete vertical activo (mayor versión) para un rubro. */
  private async resolveVertical(key: string) {
    const rows = await this.prisma.admin.verticalTemplate.findMany({ where: { key, active: true }, orderBy: { version: "desc" }, take: 1 });
    return rows[0] ?? null;
  }

  /** Arma la config del draft (prompt del rubro + datos del negocio + servicios leídos/demo). */
  private buildDraftConfig(vertical: any, businessName: string, scrape: { text?: string } | null) {
    const def = (vertical?.definition ?? {}) as Record<string, any>;
    const agent = Array.isArray(def.agents) && def.agents.length ? def.agents[0] : {};
    const demoServices = Array.isArray(def.services) ? def.services : Array.isArray(def.catalog) ? def.catalog : [];
    return {
      vertical: vertical?.key ?? "generico",
      verticalName: vertical?.name ?? "Negocio",
      businessName,
      systemPrompt: typeof agent.systemPrompt === "string" ? agent.systemPrompt : "Eres la recepción del negocio. Atiendes por WhatsApp de forma cálida y breve; agendas y resuelves dudas con la info disponible; nunca inventes precios ni horarios.",
      scrapedText: scrape?.text ? scrape.text.slice(0, 2000) : null,
      demoServices,
    };
  }

  /**
   * L3 — una huella nueva para este navegador. La web la guarda en una cookie de SU dominio y la
   * manda en el cuerpo de `crear/draft` (una cookie de la API sería de terceros y Safari la bota).
   * No se guarda nada: la firma es la prueba de que la emitimos nosotros.
   */
  @Get("crear/huella")
  crearHuella() {
    return { huella: emitirHuella(getEnv().JWT_SECRET) };
  }

  @Post("crear/draft")
  async crearDraft(@Body() body: unknown, @Req() req: Request) {
    const parsed = z
      .object({
        vertical: z.string().min(1).max(60),
        businessName: z.string().min(2).max(120),
        website: z.string().max(300).optional(),
        // M1 — `event_id` del `Lead` que disparó el navegador, para que Meta una los dos eventos
        // y no cuente el lead dos veces. Y la atribución, que acá es lo único que hay: en este
        // punto no tenemos ni correo, así que la coincidencia la hacen el `fbp`, la IP y el user
        // agent. Sin `.strict()`: una clave nueva del navegador no puede romper el generador.
        eventId: z.string().trim().max(80).optional(),
        attribution: z
          .object({ fbc: z.string().trim().max(255).optional(), fbp: z.string().trim().max(255).optional() })
          .optional(),
        // M5 — correo OPCIONAL: «te mando tu asistente para que no lo pierdas». Es lo único que
        // permite recuperar a quien arma su bot y no se registra. Opcional a propósito: pedirlo
        // antes de dejar probar el simulador baja la cantidad de gente que llega a convencerse.
        email: z.string().trim().email().max(200).optional(),
        // L3 — huella del navegador emitida por `GET /public/crear/huella`. Opcional: sin ella se
        // cuenta por IP. Una huella mal firmada vale lo mismo que ninguna.
        huella: z.string().trim().max(80).optional(),
      })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Elige un rubro y el nombre de tu negocio.");
    const ipHash = this.ipHash(req);
    // L3 — antiabuso por navegador cuando se lo reconoce (huella firmada) y por IP solo cuando no:
    // una oficina con una sola IP pública ya no deja fuera al cuarto prospecto. Ver antiabuso-generador.ts.
    const idHuella = idDeHuellaValida(parsed.data.huella, getEnv().JWT_SECRET);
    const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
    const decision = await evaluarBorrador(this.rateLimit, ipHash, idHuella, ua);
    if (!decision.permitido) {
      throw new HttpException({ statusCode: 429, message: decision.mensaje, retryAfterSeconds: decision.esperaSeg }, HttpStatus.TOO_MANY_REQUESTS);
    }

    const vertical = await this.resolveVertical(parsed.data.vertical);
    // Scrape best-effort si dieron web/IG (leerWeb): servicios/precios/horarios o demo del paquete.
    let scrape: { text?: string } | null = null;
    if (parsed.data.website) {
      const r = await fetchWebPageText(parsed.data.website).catch(() => null);
      if (r && (r as any).ok && (r as any).text) scrape = { text: String((r as any).text) };
    }
    const config = this.buildDraftConfig(vertical, parsed.data.businessName, scrape);
    const token = randomBytes(18).toString("base64url");
    const expiresAt = new Date(Date.now() + 72 * 3600 * 1000);
    const draft = await this.prisma.admin.draftSession.create({
      data: {
        token,
        vertical: config.vertical,
        businessName: parsed.data.businessName,
        website: parsed.data.website ?? null,
        ...(scrape ? { scrape: scrape as object } : {}),
        config: config as object,
        ipHash,
        expiresAt,
        ...(parsed.data.email ? { email: parsed.data.email } : {}),
      },
      select: { id: true },
    });
    // M1 — SEÑAL "Lead": armó su bot, que es el primer paso con intención real. Todavía no hay
    // cuenta, así que va por el camino sin cuenta y la identidad son el `fbp`, la IP y el user
    // agent. Best-effort: una señal de marketing no puede impedir que alguien pruebe el producto.
    //
    // La referencia es el **id** del borrador, no su token: el token materializa una cuenta, y
    // esto se le manda a Meta.
    await informarHitoSinCuenta(this.queues, "lead", {
      referencia: draft.id,
      extras: {
        eventId: parsed.data.eventId ?? null,
        eventSourceUrl: `${getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL}/crear`,
        vertical: config.vertical,
        fbc: parsed.data.attribution?.fbc ?? null,
        fbp: parsed.data.attribution?.fbp ?? null,
        clientIp: req.ip || req.socket?.remoteAddress || null,
        clientUserAgent: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 400) : null,
      },
    }).catch(() => undefined);
    // Pasos "narrados" reales para la construcción (el front los anima).
    const steps = [
      parsed.data.website ? `Leyendo ${parsed.data.website}…` : "Cargando tu rubro…",
      `Configurando tu asistente de ${config.verticalName}…`,
      "Preparando tu agenda…",
      "Listo: tu asistente ya puede atender.",
    ];
    return { token, businessName: parsed.data.businessName, verticalName: config.verticalName, scraped: !!scrape, steps };
  }

  /**
   * M5 — BAJA DE LOS CORREOS DEL CICLO, SIN SESIÓN.
   *
   * El enlace va en el pie de cada correo no transaccional, y tiene que funcionar donde la
   * persona lo abra: en el teléfono, sin estar logueada, meses después. Un link de baja que pide
   * contraseña no es un link de baja.
   *
   * **Un solo clic y queda hecho.** No hay pantalla de confirmación ni «¿seguro?»: quien aprieta
   * «dar de baja» ya decidió, y poner un paso más es lo que hace que la gente marque «spam» en
   * vez de insistir — y eso arrastra el dominio entero, incluidos los correos de cobro.
   *
   * Es `GET` a propósito, porque un enlace de correo no puede ser `POST`. Eso lo hace vulnerable
   * a que un prefetch del cliente de correo lo dispare, y es un riesgo ACEPTADO: lo peor que pasa
   * es que alguien quede dado de baja sin querer, y eso se revierte desde el panel. Al revés —un
   * enlace que no funciona— se paga en reputación del dominio.
   */
  @Get("baja/:token")
  async bajaDeCorreos(@Param("token") token: string, @Res() res: Response) {
    const web = getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL;
    let ok = false;
    try {
      // El formato se valida ANTES de ir a la base: 48 hexadecimales. Sin esto, cualquier cadena
      // que llegue en la URL se convierte en una consulta.
      const limpio = String(token ?? "").trim();
      if (/^[0-9a-f]{48}$/.test(limpio)) {
        // Se escribe en los ajustes DEL USUARIO, no de la organización: la baja es de la persona
        // que recibe el correo. Dos socios de la misma cuenta pueden decidir distinto.
        const u = await this.prisma.admin.user.findUnique({ where: { unsubscribeToken: limpio }, select: { id: true, settings: true } });
        if (u) {
          const previo = ((u.settings as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
          await this.prisma.admin.user.update({
            where: { id: u.id },
            data: { settings: { ...previo, correosDelCiclo: false, correosDelCicloBajaEn: new Date().toISOString() } as object },
          });
          ok = true;
        }
      }
    } catch {
      // Un token que no existe y uno mal formado dan el MISMO resultado: un mensaje distinto por
      // caso le diría a quien pruebe tokens al azar cuáles existen.
      ok = false;
    }
    // La confirmación la muestra la web, que es donde está el diseño de la marca.
    res.redirect(302, `${web}/baja?ok=${ok ? "1" : "0"}`);
  }

  /**
   * M5 — BAJA de los recordatorios de UN BORRADOR.
   *
   * No hay usuario al que colgarle la preferencia: esa persona nunca creó cuenta. Lo que
   * identifica a ese correo es el token del propio borrador, así que la baja se escribe en la
   * fila: se marcan los dos hitos como enviados y el ciclo deja de mirarla.
   *
   * Es menos elegante que una preferencia de usuario y es lo correcto: lo que la persona pidió
   * es «no me escribas más por este asistente», y eso es exactamente lo que hace.
   */
  @Get("baja-borrador/:token")
  async bajaDelBorrador(@Param("token") token: string, @Res() res: Response) {
    const web = getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL;
    let ok = false;
    try {
      const limpio = String(token ?? "").trim();
      // Los tokens del borrador son `base64url` de 18 bytes (24 caracteres).
      if (/^[A-Za-z0-9_-]{20,40}$/.test(limpio)) {
        const r = await this.prisma.admin.draftSession
          .updateMany({ where: { token: limpio }, data: { recordatorios: ["2h", "48h"] as object } })
          .catch(() => ({ count: 0 }));
        ok = r.count === 1;
      }
    } catch {
      ok = false;
    }
    res.redirect(302, `${web}/baja?ok=${ok ? "1" : "0"}`);
  }

  /**
   * El borrador del generador `/crear`, para retomarlo. Lo usa `/registro` para no pedir dos veces
   * lo que el cliente ya escribió (recorrido QA, 12-dic-2026): nombre del negocio, correo y rubro.
   * Nada más del borrador sale de acá (ni lo leído de su web, ni el prompt armado). 404 si venció.
   */
  @Get("crear/:token")
  async crearGet(@Param("token") token: string) {
    const limpio = String(token ?? "").trim();
    const d = /^[A-Za-z0-9_-]{10,120}$/.test(limpio) ? await this.prisma.admin.draftSession.findUnique({ where: { token: limpio } }) : null;
    if (!d || d.expiresAt < new Date()) throw new NotFoundException("Este borrador expiró. Crea tu asistente de nuevo.");
    const cfg = (d.config ?? {}) as Record<string, any>;
    return {
      token: d.token,
      businessName: d.businessName,
      email: d.email ?? null,
      vertical: d.vertical,
      verticalName: cfg.verticalName ?? "Negocio",
      messagesUsed: d.messagesUsed,
      messagesLimit: 15,
      materialized: d.status === "materialized",
    };
  }

  @Post("crear/:token/simulate")
  async crearSimulate(@Param("token") token: string, @Body() body: unknown) {
    const parsed = z
      .object({ history: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(2000) })).max(30) })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Mensaje inválido");
    const d = await this.prisma.admin.draftSession.findUnique({ where: { token } });
    if (!d || d.expiresAt < new Date()) throw new BadRequestException("Este borrador expiró. Crea tu asistente de nuevo.");
    if (d.messagesUsed >= 15) return { reply: "Probaste bastante el asistente. Crea tu cuenta gratis para guardarlo y seguir conversando sin límite.", capped: true, messagesUsed: d.messagesUsed, messagesLimit: 15 };

    const cfg = (d.config ?? {}) as Record<string, any>;
    const servicesBlock = Array.isArray(cfg.demoServices) && cfg.demoServices.length
      ? `\n\nServicios de ejemplo (${cfg.businessName}):\n${cfg.demoServices.slice(0, 8).map((s: any) => `- ${s.name ?? s.nombre ?? s}${s.price || s.precio ? ` ($${s.price ?? s.precio})` : ""}`).join("\n")}`
      : "";
    const scrapedBlock = cfg.scrapedText ? `\n\nInformación leída del sitio del negocio:\n${cfg.scrapedText}` : "";
    const system = `${cfg.systemPrompt}\n\nEres el asistente de "${cfg.businessName}". Saluda con ese nombre. Esto es una DEMO: puedes cotizar y agendar una hora de ejemplo, pero no hay sistema real detrás. Sé breve (2-3 frases).${servicesBlock}${scrapedBlock}`;

    const env = getEnv();
    const ai = createAIRouter({ anthropicApiKey: env.ANTHROPIC_API_KEY, openaiApiKey: env.OPENAI_API_KEY });
    let reply = "Hola 👋 ¿en qué te puedo ayudar?";
    try {
      const resp = await ai.chat({
        model: env.AI_DEFAULT_MODEL || "gpt-4o-mini",
        system,
        messages: parsed.data.history.map((m) => ({ role: m.role, content: m.content })),
        tools: [],
        maxTokens: 300,
      });
      if (resp?.text) reply = resp.text;
    } catch {
      reply = "Ahora mismo no puedo responder la demo, pero al crear tu cuenta tu asistente quedará listo para atender.";
    }
    await this.prisma.admin.draftSession.update({ where: { token }, data: { messagesUsed: { increment: 1 } } });
    return { reply, messagesUsed: d.messagesUsed + 1, messagesLimit: 15, capped: d.messagesUsed + 1 >= 15 };
  }
}
