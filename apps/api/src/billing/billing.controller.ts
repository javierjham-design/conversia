import { BadRequestException, Body, Controller, Get, Post, Put, Req, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { z } from "zod";
import { getEnv, brandOf, billingReturnUrls } from "@conversia/config";
import { leerMuestraConsumoCreditos, leerPromedioDelRubro, messageWalletQuota, raiseException, refillMessageWallet } from "@conversia/database";
import { AUTO_RECARGA_DEFAULTS, CLP_PER_USD_REF, diasDePruebaRestantes, regaloDeBienvenida, CREDITOS_POR_CONVERSACION_POR_DEFECTO, MAX_RECARGAS_MES, PREFIJO_ORDEN_RECARGA, RECARGAS_POR_DEFECTO, VERSION_TEXTO_CONSENTIMIENTO, bonoDePacks, estimarAlcance, explicarBase, frasePorSaldo, ritmoDelPeriodo, horizonteDeVencimiento, textoDeConsentimiento, topeMensualPorDefecto, vencimientoDeLoComprado } from "@conversia/agents";
import { fbcDesdeFbclid } from "@conversia/types";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { informarCompraSinCuenta, informarHitoCapiApi } from "../common/funnel-capi";
import { adquisicionNueva, etiquetarConversacionPagada, origenDelRef, type OrigenDelRef, type PagoAtribuido } from "../common/atribucion-origen";
import { requireContext } from "../tenancy/context";
import { requirePermission } from "../tenancy/permissions";
import { getTemplateUsage } from "../common/plan-limits";
import { createPaymentProvider, flowSign, verifyLemonSqueezySignature, verifyStripeSignature } from "./payment-provider";
import { flowCollect, flowCustomerCreate, flowRegisterCard, flowRegisterStatus } from "./flow-subscriptions";
import { PaymentSettingsService } from "./payment-settings.service";
import { isLotPack, packUnitForOrg } from "./pack-unit";
import { sendEmail } from "../common/email";
import { DIAS_PARA_RECLAMAR, compraPreviaDelPago } from "../public/compra-previa";
import { esLaRecargaDelCliente, explicarRecargaInvalida, recargaDelPlan, recargaDeUnPlan, recargaMasBarata } from "./recarga-del-plan";
import { cortesiaDelPlan, diasDelPeriodo, finDelPeriodo, incluidoDelPlan, planDePrepagoEnVenta, planesDePrepagoEnVenta, type UnidadPrepago } from "./plan-prepago";
import { PREFIJO_ORDEN_SUSCRIPCION, reservarCobro } from "./cobro-en-vuelo";
import { revisarTope, techoDelTope } from "./tope-recarga";
import { condicionesDeCobro } from "./condiciones";
import { readAiModelPolicy } from "../agents/model-policy";
import { resolveConsent } from "./auto-recharge-consent";

/**
 * Facturación del TENANT (su propia suscripción). Vista del plan actual, uso
 * vs. límites, facturas y checkout para cambiar de plan. Todo tenant-scoped
 * (withTenant / RLS). Las credenciales de pasarela salen del gestor (BD/env).
 */
/**
 * v3 — la casilla de recarga automática del pago. OPCIONAL y sin default: no enviarla NO es
 * consentir. La pantalla la manda pre-marcada; el servidor nunca lo infiere.
 */
const AUTO_RECARGA_EN_EL_PAGO = z.object({ enabled: z.boolean(), consentTextVersion: z.string().max(40).optional() });

@Controller("billing")
export class BillingController {
  constructor(
    private prisma: PrismaService,
    private paymentSettings: PaymentSettingsService,
    // COP 4 — cola para la señal del embudo hacia Meta Ads (apagada por bandera).
    private queues: QueueService,
  ) {}

  @Get("me")
  overview() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const [org, sub, usage, aiToday, invoices, paymentMethod] = await Promise.all([
        tx.organization.findUnique({ where: { id: ctx.organizationId } }),
        tx.subscription.findFirst({ orderBy: { createdAt: "desc" } }),
        Promise.all([
          tx.agent.count({ where: { deletedAt: null } }),
          tx.channelConnection.count({ where: { status: "active" } }),
          tx.workflow.count({ where: { deletedAt: null } }),
          tx.organizationUser.count({ where: { active: true } }),
        ]),
        tx.usageEvent.aggregate({ where: { type: "ai_tokens", occurredAt: { gte: startOfDay } }, _sum: { quantity: true } }),
        tx.invoice.findMany({ orderBy: { createdAt: "desc" }, take: 12 }),
        tx.paymentMethod.findFirst({ orderBy: { createdAt: "desc" } }),
      ]);
      // Los planes son globales; se leen con el cliente admin (catálogo público)
      const plan = sub ? await this.prisma.admin.plan.findUnique({ where: { id: sub.planId } }) : null;
      const [agents, channels, workflows, users] = usage;
      const limits = (plan?.limits ?? {}) as Record<string, number>;
      const aiBudget = limits.aiTokensDaily ?? getEnv().AI_DAILY_TOKEN_BUDGET_PER_ORG;

      // Estado de cobro para el aviso en la UI (gracia / suspensión).
      const billingSettings = ((org?.settings as Record<string, any>)?.billing ?? {}) as { state?: string; graceEndsAt?: string };
      const billingState =
        org?.status === "SUSPENDED" || org?.status === "CANCELLED"
          ? "suspended"
          : sub?.status === "PAST_DUE"
            ? "grace"
            : "ok";

      // Prueba de 7 días: días restantes para el banner de cuenta regresiva.
      // Si el registro/tick aún no fijó settings.trial, se calcula desde createdAt.
      const trialSettings = ((org?.settings as Record<string, any>)?.trial ?? null) as
        | { endsAt?: string; state?: string }
        | null;
      const trialEndsAt =
        org?.status === "TRIAL"
          ? new Date(trialSettings?.endsAt ?? org.createdAt.getTime() + 7 * 86_400_000)
          : trialSettings?.state === "disabled" && trialSettings?.endsAt
            ? new Date(trialSettings.endsAt)
            : null;
      const trial = trialEndsAt
        ? {
            state: trialSettings?.state === "disabled" ? ("disabled" as const) : ("active" as const),
            endsAt: trialEndsAt.toISOString(),
            daysLeft: Math.max(0, Math.ceil((trialEndsAt.getTime() - Date.now()) / 86_400_000)),
          }
        : null;

      return {
        organization: { name: org?.name, status: org?.status, currency: org?.currency },
        billing: { state: billingState, graceEndsAt: billingSettings.graceEndsAt ?? null, trial },
        plan: plan
          ? {
              code: plan.code,
              name: plan.name,
              priceClp: Number(plan.priceClp),
              priceUsd: Number(plan.priceUsd),
              priceClpYearly: plan.priceClpYearly != null ? Number(plan.priceClpYearly) : null,
              priceUsdYearly: plan.priceUsdYearly != null ? Number(plan.priceUsdYearly) : null,
              // Cadencia REAL de la suscripción (el mismo plan puede ser mensual o anual).
              interval: sub?.interval ?? plan.interval,
              custom: (plan.features as any)?.custom === true,
            }
          : null,
        // Facturables a medida del tenant (se suman a la base del plan).
        billables: this.readBillables(org),
        subscription: sub
          ? {
              status: sub.status,
              periodEnd: sub.periodEnd,
              interval: sub.interval,
              /** v3 — días del período del plan (30/60/90): lo que dura lo que ya pagó. */
              periodDays: plan?.periodDays ?? null,
              /** v3 — ¿pidió cambiar de plan para el próximo período? */
              nextPlanCode: (() => {
                const v = (org?.settings as Record<string, unknown> | null)?.nextPlanCode;
                return typeof v === "string" && v.trim() ? v : null;
              })(),
              /** La renovación automática está encendida salvo que haya pedido cancelar. */
              renovacionAutomatica: sub.cancelAtPeriodEnd !== true,
            }
          : null,
        usage: {
          agents: { used: agents, limit: limits.agents ?? null },
          channels: { used: channels, limit: limits.channels ?? null },
          workflows: { used: workflows, limit: limits.workflows ?? null },
          users: { used: users, limit: limits.users ?? null },
          aiTokensToday: { used: Number(aiToday._sum.quantity ?? 0), limit: aiBudget },
        },
        // Mensajes de plantilla (los que Meta cobra): cupo incluido + excedente.
        templates: await getTemplateUsage(tx),
        invoices,
        paymentMethod: paymentMethod
          ? {
              provider: paymentMethod.provider,
              brand: paymentMethod.brand,
              last4: paymentMethod.last4,
              // §4 — ¿sirve para COBROS AUTOMÁTICOS? `null` = todavía no se sabe, que es la
              // verdad al registrar: la pasarela informa la MARCA de la tarjeta, no si es de
              // crédito o de débito. Se resuelve con el primer cobro. El panel tiene que
              // poder decir las tres cosas, porque "no sabemos" es distinto de "no sirve".
              autoChargeable: paymentMethod.autoChargeable,
            }
          : null,
        // Proveedor con el que pagaría hoy (asignado por TuBot o según moneda)
        paymentProvider: ((org?.settings as any)?.paymentProvider as string | undefined) ?? ((org?.currency ?? "CLP") === "CLP" ? "flow" : "lemonsqueezy"),
      };
    });
  }

  /** Catálogo público de planes para elegir/upgradear. */
  /** Catálogo para el tenant: TODOS los planes activos (Enterprise incluido), por precio. */
  /** ¿Plan gratis/de prueba? (costo 0 en ambas monedas). No contratable desde el panel. */
  private isFreePlan(plan: { priceClp: unknown; priceUsd: unknown }): boolean {
    return Number(plan.priceClp) <= 0 && Number(plan.priceUsd) <= 0;
  }

  @Get("plans")
  async plans() {
    const ctx = requireContext();
    // Catálogo POR MARCA (F5/H9): un tenant solo ve los planes de su marca. Una org
    // conversia ve conversia_*; una org tubot ve exactamente lo de hoy (brand default).
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true } });
    const brand = brandOf(org).key;
    const rows = await this.prisma.admin.plan.findMany({ where: { active: true, brand } });
    // v3 — la RECARGA de cada plan y el TEXTO del consentimiento viajan con el plan.
    //
    // La pantalla de contratar tiene que mostrar la casilla de recarga automática con el monto
    // y el tope DEL PLAN QUE SE ESTÁ CONTRATANDO, no del que el cliente tiene ahora (viene de
    // la prueba, o de otro plan con otro precio de recarga). Y el texto lo redacta el servidor:
    // es el que se guarda al aceptar, y si la pantalla lo escribiera aparte, lo mostrado y lo
    // guardado podrían decir montos distintos — y ante un reclamo vale lo que se mostró.
    const recargas = await this.prisma.admin.messagePackage
      .findMany({
        where: { brand, type: "credit", active: true, planCode: { in: rows.map((pl) => pl.code) } },
        select: { code: true, name: true, credits: true, priceClp: true, priceUsd: true, planCode: true },
      })
      .catch(() => []);
    const recargaDe = new Map(recargas.filter((r) => r.planCode).map((r) => [r.planCode as string, r]));
    return (
      rows
        // FUSIBLE: el plan costo 0 (free/prueba) NO se muestra a los tenants —
        // solo existe en el entorno externo (registro). Si fuera contratable
        // aquí, un cliente podría renovar la prueba eternamente sin pagar.
        .filter((pl) => !this.isFreePlan(pl))
        .map((pl) => {
          const r = recargaDe.get(pl.code);
          const topeClp = r ? topeMensualPorDefecto(Number(r.priceClp)) : null;
          return {
            ...pl,
            priceClp: Number(pl.priceClp),
            priceUsd: Number(pl.priceUsd),
            priceClpYearly: pl.priceClpYearly != null ? Number(pl.priceClpYearly) : null,
            priceUsdYearly: pl.priceUsdYearly != null ? Number(pl.priceUsdYearly) : null,
            custom: (pl.features as any)?.custom === true,
            recarga: r ? { code: r.code, name: r.name, credits: r.credits, priceClp: Number(r.priceClp), priceUsd: Number(r.priceUsd) } : null,
            topeRecargaClp: topeClp,
            consentTexto:
              r && topeClp != null
                ? textoDeConsentimiento({
                    recarga: { credits: r.credits, priceClp: Number(r.priceClp) },
                    topeClp,
                    umbralCreditos: AUTO_RECARGA_DEFAULTS.umbralCreditos,
                    recargasDelTope: RECARGAS_POR_DEFECTO,
                  })
                : null,
            consentTextVersion: VERSION_TEXTO_CONSENTIMIENTO,
          };
        })
        .sort((a, b) => a.priceClp - b.priceClp)
    );
  }

  /**
   * Resumen de consumo de la bolsa para el contador (F5/H26; F3 lo consume): saldo,
   * consumo del mes por categoría, proyección simple (promedio diario × días restantes)
   * y si se cruzó el 80 %. Las alertas al 80 % las emite notifyWalletThresholds al debitar.
   */
  /** Features del plan vigente (suscripción ACTIVE/TRIALING; free si no hay). */
  private async activePlanFeatures(organizationId: string): Promise<Record<string, unknown>> {
    const admin = this.prisma.admin;
    const sub = await admin.subscription.findFirst({ where: { organizationId, status: { in: ["ACTIVE", "TRIALING"] } }, orderBy: { createdAt: "desc" }, select: { planId: true } });
    const plan = sub?.planId
      ? await admin.plan.findUnique({ where: { id: sub.planId }, select: { features: true } })
      : await admin.plan.findUnique({ where: { code: "free" }, select: { features: true } });
    return (plan?.features as Record<string, unknown> | undefined) ?? {};
  }

  /** V2-1 — medidor de la bolsa de CONVERSACIONES (solo lectura; la lógica vive en el worker). */
  /**
   * CRE 2 — medidor de la bolsa de LOTES, que sirve a las dos unidades (conversaciones y
   * Créditos IA): el saldo, el rollover y la gracia funcionan igual; lo único que cambia es
   * cómo se llama la unidad y cuánta gracia hay. `unit` y `graceLimit` entran por parámetro
   * para que el panel muestre la palabra correcta en vez de decirle "conversaciones" a quien
   * compró créditos.
   */
  private async conversationWalletSummary(organizationId: string, included: number, opts: { unit?: "conversation" | "credit"; graceLimit?: number } = {}) {
    const admin = this.prisma.admin;
    const now = new Date();
    // VENCE PRONTO = dentro de 7 días, no «lo que queda del mes del calendario».
    // El cupo del plan vence 30 días después de acreditarse, y el período empieza el día que
    // el cliente contrató: si contrató un día 20, su saldo vence el 19 del mes siguiente y la
    // ventana vieja —hasta el día 1— informaba CERO con todo el saldo a punto de caducar.
    const horizonte = horizonteDeVencimiento(now);
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [lotsAgg, wallet, expAgg, debits, sub] = await Promise.all([
      admin.conversationCreditLot.aggregate({ _sum: { remaining: true }, where: { organizationId, remaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } }),
      admin.conversationWallet.findUnique({ where: { organizationId }, select: { graceUsed: true, periodStart: true } }),
      admin.conversationCreditLot.aggregate({ _sum: { remaining: true }, where: { organizationId, remaining: { gt: 0 }, expiresAt: { gt: now, lt: horizonte } } }),
      admin.conversationCreditLedger.count({ where: { organizationId, reason: "conversation_debit", createdAt: { gte: since } } }),
      admin.subscription.findFirst({ where: { organizationId, status: { in: ["ACTIVE", "TRIALING"] } }, orderBy: { createdAt: "desc" }, select: { periodStart: true, periodEnd: true, planId: true } }),
    ]);
    // Acreditación PENDIENTE del período (solo display): el lote real lo crea el worker
    // (perezoso) al primer débito; sin esto, una org recién contratada (o recién
    // UPGRADEADA) vería "consumido 100 de 100" hasta su primera conversación. Mismo
    // criterio que el worker: ¿existe ya el asiento plan_renewal de (plan, período)?
    const floorDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    const subPeriod = sub?.periodStart ? floorDay(sub.periodStart) : Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    // ¿Ya se creó el lote del plan DE ESTE período? (cubre también acreditaciones
    // previas a este cambio, que no llevaban refId). Si no, se muestra como pendiente.
    const accrued = included > 0
      ? await admin.conversationCreditLot.findFirst({ where: { organizationId, source: "plan", createdAt: { gte: new Date(subPeriod) } }, select: { id: true } })
      : null;
    const pendingAccrual = included > 0 && !accrued ? included : 0;
    const lots = (lotsAgg._sum.remaining ?? 0) + pendingAccrual;
    const grace = wallet?.graceUsed ?? 0;
    const consumed = Math.max(0, included - lots);
    const dayOfMonth = now.getUTCDate();
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const projected = Math.round(debits + (debits / Math.max(1, dayOfMonth)) * Math.max(0, daysInMonth - dayOfMonth));
    const pctUsed = included > 0 ? Math.round((consumed / included) * 100) : 0;
    return {
      unit: opts.unit ?? ("conversation" as const),
      balance: lots - grace,
      included,
      consumed,
      remaining: lots - grace,
      graceUsed: grace,
      graceLimit: opts.graceLimit ?? 20,
      expiringSoon: expAgg._sum.remaining ?? 0,
      byCategory: {},
      projected,
      pctUsed,
      over80: included > 0 && pctUsed >= 80,
      // CRE 3 — EL MEDIDOR: la traducción de créditos a algo que el dueño entienda.
      // "Te quedan 1.240 créditos" no le dice nada; "≈ 140 conversaciones ≈ 18 días" sí.
      // Solo aplica a la unidad de créditos (una conversación ya se cuenta de a una).
      ...(opts.unit === "credit" ? { medidor: await this.creditMeter(organizationId, lots - grace) } : {}),
      // v3 — EL MEDIDOR DEL PERÍODO. «Te quedan 18 días de saldo» no contesta lo único que el
      // cliente quiere saber cuando pagó 90 días por adelantado: si llega al final de lo que ya
      // pagó. Un trimestral con saldo para 40 días está en problemas; un mensual con 40, no.
      ...(opts.unit === "credit" ? await this.medidorDelPeriodo(organizationId, sub, lots - grace, now) : {}),
    };
  }

  /**
   * v3 — el período en curso, el ritmo y qué conviene hacer. Solo para la unidad de créditos.
   *
   * La aritmética es `ritmoDelPeriodo` de `@conversia/agents`, y el ritmo diario sale del MISMO
   * `estimarAlcance` que alimenta el medidor de arriba y los avisos del worker: si se
   * recalculara acá, la pantalla diría «te alcanza hasta el día 76» y el aviso del mismo
   * momento otra cosa.
   */
  private async medidorDelPeriodo(
    organizationId: string,
    sub: { periodStart: Date | null; periodEnd: Date | null; planId: string } | null,
    saldo: number,
    now: Date,
  ): Promise<Record<string, unknown>> {
    if (!sub?.periodStart || !sub.periodEnd) return {};
    const medidor = await this.creditMeter(organizationId, saldo).catch(() => null);
    const periodo = ritmoDelPeriodo({
      inicio: sub.periodStart,
      fin: sub.periodEnd,
      ahora: now,
      saldo,
      porDia: medidor?.porDia ?? null,
    });
    if (!periodo) return {};

    // QUÉ CONVIENE HACER. Solo se recomienda algo cuando de verdad falta saldo para llegar al
    // fin del período, y el umbral es UNA recarga de su plan —no un 400 escrito a mano—: por
    // debajo de eso, una recarga manual lo resuelve y cambiarse de plan es desproporcionado.
    const recarga = await recargaDelPlan(organizationId).catch(() => null);
    const faltan = periodo.faltanProyectados;
    let recomendacion: { que: "cambiar_plan" | "subir_tope"; porque: string; planCode?: string } | null = null;
    if (recarga && faltan !== null && faltan > recarga.credits) {
      const barata = await recargaMasBarata().catch(() => null);
      if (barata && barata.recarga.code !== recarga.code) {
        recomendacion = {
          que: "cambiar_plan",
          planCode: barata.recarga.planCode,
          porque:
            `A este ritmo te faltan ~${faltan.toLocaleString("es-CL")} créditos para llegar al fin del período. ` +
            `Con el ${barata.planName} tu recarga costaría $${barata.recarga.priceClp.toLocaleString("es-CL")} en vez de ` +
            `$${recarga.priceClp.toLocaleString("es-CL")}.`,
        };
      } else {
        // Ya está en el plan con la recarga más barata: lo que queda es dejar que la recarga
        // automática haga su trabajo sin topar.
        recomendacion = {
          que: "subir_tope",
          porque:
            `A este ritmo te faltan ~${faltan.toLocaleString("es-CL")} créditos para llegar al fin del período. ` +
            "Tu plan ya es el de la recarga más barata; conviene revisar el tope de recargas automáticas.",
        };
      }
    }
    return { periodo, recomendacion };
  }

  /**
   * CRE 3 — estimación de alcance del saldo de créditos.
   *
   * La aritmética es `estimarAlcance` de `@conversia/agents` y la muestra la lee
   * `leerMuestraConsumoCreditos` de `@conversia/database`: las MISMAS dos piezas que usa el
   * worker para los avisos (`getAiCreditsMeter`). Acá solo cambia el cliente de base de
   * datos, no el cálculo — si no fuera así, el panel diría "≈ 18 días" y el aviso del mismo
   * momento "≈ 6 días", y el dueño dejaría de creerle a los dos.
   */
  private async creditMeter(organizationId: string, restantes: number) {
    const admin = this.prisma.admin;
    const org = await admin.organization
      .findUnique({ where: { id: organizationId }, select: { settings: true } })
      .catch(() => null);
    const rubro = String((((org?.settings ?? {}) as Record<string, any>).general ?? {}).industry ?? "");
    // Cada lectura accesoria degrada a su valor neutro: una muestra que no se pudo leer da
    // una estimación con el promedio del rubro o el general, nunca un error en pantalla.
    const propio = await this.prisma
      .withTenant(organizationId, (tx) => leerMuestraConsumoCreditos(tx, organizationId))
      .catch(() => ({ conversaciones: 0, creditos: 0, dias: 0 }));
    const promedioDelRubro = await leerPromedioDelRubro(admin, rubro).catch(() => null);
    const e = estimarAlcance({ restantes, propio, promedioDelRubro });
    return {
      conversaciones: e.conversaciones,
      dias: e.dias,
      creditosPorConversacion: e.creditosPorConversacion,
      base: e.base,
      muestra: e.muestra,
      frase: frasePorSaldo(e),
      explicacion: explicarBase(e),
      /** v3 — créditos por día al ritmo observado; lo usa el medidor del período. */
      porDia: e.porDia,
    };
  }

  /**
   * CRE 3 — LO QUE COBRA META, informativo.
   *
   * Decisión del dueño (27-oct): **cada cliente paga a Meta con su propia tarjeta**. Eso
   * significa que al cliente le llegan DOS cobros y hasta ahora el panel solo le mostraba
   * uno: veía su plan de Conversia y no tenía dónde enterarse de cuánto le está cobrando
   * Meta por los mensajes. Un cargo que aparece en la tarjeta sin explicación en ninguna
   * parte es la receta de un reclamo.
   *
   * Sale de `usage_events` de tipo `whatsapp_message`, que es donde el worker anota el costo
   * que informa Meta en cada estado de entrega. Conversia NO cobra esto: solo lo muestra.
   * El monto en pesos es APROXIMADO (Meta factura en dólares) y así se dice en pantalla.
   */
  @Get("meta-costs")
  async metaCosts() {
    const ctx = requireContext();
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const rows = await this.prisma.admin.usageEvent
      .findMany({
        where: { organizationId: ctx.organizationId, type: "whatsapp_message", occurredAt: { gte: since } },
        select: { costUsd: true, meta: true },
        take: 20_000,
      })
      .catch(() => []);
    const porCategoria: Record<string, { mensajes: number; usd: number }> = {};
    let usd = 0;
    let mensajes = 0;
    for (const r of rows) {
      const m = (r.meta ?? {}) as Record<string, unknown>;
      // `billable: false` son mensajes que Meta NO cobra (ventana de servicio gratuita):
      // contarlos infla el total y asusta al cliente por nada.
      if (m.billable === false) continue;
      const c = r.costUsd != null ? Number(r.costUsd) : 0;
      const cat = String(m.category ?? "otro");
      (porCategoria[cat] ??= { mensajes: 0, usd: 0 });
      porCategoria[cat].mensajes += 1;
      porCategoria[cat].usd += c;
      usd += c;
      mensajes += 1;
    }
    const redondear = (n: number) => Math.round(n * 100) / 100;
    return {
      mensajes,
      usd: redondear(usd),
      // Referencia de conversión (`CLP_PER_USD_REF`): aproximada a propósito, porque Meta
      // factura en dólares y el tipo de cambio del día no lo decide Conversia.
      clpAprox: Math.round(usd * CLP_PER_USD_REF),
      clpPorUsd: CLP_PER_USD_REF,
      porCategoria: Object.fromEntries(Object.entries(porCategoria).map(([k, v]) => [k, { mensajes: v.mensajes, usd: redondear(v.usd) }])),
      desde: since.toISOString(),
    };
  }

  @Get("wallet/summary")
  async walletSummary() {
    const ctx = requireContext();
    const admin = this.prisma.admin;
    // V2-1: planes por conversación (conversationDebitsWallet) → medidor de conversaciones.
    const feats = await this.activePlanFeatures(ctx.organizationId);
    // CRE 2 — Créditos IA: mismo medidor, otra unidad y otra gracia (100, §6).
    if (feats.aiCreditsWallet === true) {
      return this.conversationWalletSummary(ctx.organizationId, Number(feats.aiCreditsIncluded) || 0, { unit: "credit", graceLimit: 100 });
    }
    if (feats.conversationDebitsWallet === true) {
      return this.conversationWalletSummary(ctx.organizationId, Number(feats.conversationsIncluded) || 0);
    }
    const wallet = await admin.messageWallet.findUnique({
      where: { organizationId: ctx.organizationId },
      select: { balance: true, includedPerPeriod: true },
    });
    const balance = wallet?.balance ?? 0;
    const included = wallet?.includedPerPeriod ?? 0;
    const now = new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const ledger = await admin.walletLedger.findMany({
      where: { organizationId: ctx.organizationId, reason: "send_debit", createdAt: { gte: since } },
      select: { delta: true, category: true },
    });
    const byCategory: Record<string, number> = {};
    let consumed = 0;
    for (const l of ledger) {
      const amt = Math.abs(l.delta);
      consumed += amt;
      const cat = l.category ?? "otro";
      byCategory[cat] = (byCategory[cat] ?? 0) + amt;
    }
    const dayOfMonth = now.getUTCDate();
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const daysLeft = Math.max(0, daysInMonth - dayOfMonth);
    const avgDaily = consumed / Math.max(1, dayOfMonth);
    const projected = Math.round(consumed + avgDaily * daysLeft);
    const pctUsed = included > 0 ? Math.round((consumed / included) * 100) : 0;
    return { balance, included, consumed, byCategory, projected, pctUsed, over80: included > 0 && pctUsed >= 80 };
  }

  // ============================ SUSCRIPCIÓN RECURRENTE ============================
  // La API INICIA (registrar tarjeta, primer cobro, pago manual); el worker (engine +
  // reconciliación) APLICA las transiciones de estado leyendo payment_attempts. Requiere
  // la migración 20260818000000 aplicada y credenciales de Flow.

  /**
   * Monto a cobrar: base de la cadencia + facturables a medida (misma regla que el engine).
   *
   * RESPETA EL PRECIO SELLADO. Antes no lo hacía, y eso significaba que a la MISMA
   * organización el motor recurrente le cobraba su precio de grandfathering y «Pagar ahora»
   * de la pantalla le cobraba el precio nuevo del plan: dos montos distintos para el mismo
   * período, según por dónde entrara el cobro. Con el catálogo v3 dejaba de ser teórico —
   * el mensual pasa de $24.990 a $34.990, así que un cliente sellado en $24.990 que apretara
   * «Pagar ahora» se habría encontrado con $10.000 más. La regla es la de `buildEngineSub`:
   * el sello manda en la cadencia mensual; la anual usa el precio vigente (no se sella).
   */
  private subAmount(
    plan: { priceClp: unknown; priceUsd: unknown; priceClpYearly: unknown; priceUsdYearly: unknown },
    interval: string,
    currency: string,
    org: { settings?: unknown } | null,
    sub?: { lockedPriceClp?: unknown; lockedPriceUsd?: unknown } | null,
  ): number {
    const yearly = interval === "yearly";
    const lockedClp = sub?.lockedPriceClp != null ? Number(sub.lockedPriceClp) : null;
    const lockedUsd = sub?.lockedPriceUsd != null ? Number(sub.lockedPriceUsd) : null;
    const base = currency === "CLP"
      ? (yearly && plan.priceClpYearly != null ? Number(plan.priceClpYearly) : lockedClp ?? Number(plan.priceClp))
      : (yearly && plan.priceUsdYearly != null ? Number(plan.priceUsdYearly) : lockedUsd ?? Number(plan.priceUsd));
    return base + this.readBillables(org).reduce((a, b) => a + b.amount, 0);
  }

  private async flowCfg() {
    const s = await this.paymentSettings.get();
    if (!s.flow?.apiKey || !s.flow?.secretKey || !s.flow?.baseUrl) throw new BadRequestException("Flow no está configurado para suscripciones.");
    return s.flow;
  }

  /** Alta: elige plan+cadencia y devuelve la URL de Flow para registrar la tarjeta. */
  @Post("subscription/start")
  async subscriptionStart(@Body() body: unknown) {
    const ctx = requirePermission("billing:write");
    const parsed = z
      .object({ planCode: z.string(), billingInterval: z.enum(["monthly", "yearly"]).default("monthly"), autoRecharge: AUTO_RECARGA_EN_EL_PAGO.optional() })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("planCode requerido");
    const plan = await this.prisma.admin.plan.findUnique({ where: { code: parsed.data.planCode } });
    if (!plan || !plan.active) throw new BadRequestException("Plan no disponible");
    // FUSIBLE anti-prueba-eterna (mismo criterio que checkout): sin planes costo 0.
    if (this.isFreePlan(plan)) throw new BadRequestException("Ese plan no es contratable — elige un plan de pago");
    await this.assertPlanBrand(ctx.organizationId, plan);
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId } });
    const user = await this.prisma.admin.user.findUnique({ where: { id: ctx.userId }, select: { email: true, name: true } });
    const cfg = await this.flowCfg();
    // Cliente Flow (reutiliza el existente si ya lo hay en una suscripción previa).
    const existing = await this.prisma.admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } });
    let customerRef = existing?.providerCustomerRef ?? null;
    if (!customerRef) {
      customerRef = await flowCustomerCreate(cfg, { name: org?.name ?? "Cliente", email: user?.email ?? "facturacion@tubot.cl", organizationId: ctx.organizationId });
    }
    // Registra/actualiza la suscripción (aún sin cobrar; estado TRIALING hasta la tarjeta).
    const data = { planId: plan.id, interval: parsed.data.billingInterval, providerCustomerRef: customerRef, cancelAtPeriodEnd: false };
    if (existing) await this.prisma.admin.subscription.update({ where: { id: existing.id }, data });
    else await this.prisma.admin.subscription.create({ data: { organizationId: ctx.organizationId, status: "TRIALING", ...data } });
    let reg: { url: string; token: string };
    try {
      // Retorno POR MARCA (hallazgo 3): TuBot vuelve a /billing?card=1 (igual que siempre);
      // una org Conversia vuelve a /cobros?card=1, que es la pantalla que SÍ existe en su panel.
      reg = await flowRegisterCard(cfg, { customerId: customerRef, urlReturn: billingReturnUrls(org).card });
    } catch (err) {
      // El comercio aún no tiene contratado "cobro automático" en Flow: error
      // claro y marcado para que el frontend caiga al checkout de pago único.
      if (/automatic charge/i.test((err as Error).message)) {
        throw new BadRequestException(
          "FLOW_NO_AUTO_CHARGE: tu cuenta de Flow aún no tiene habilitado el cobro automático (suscripciones). Actívalo en el panel de Flow o contacta a Flow; mientras tanto procesamos un pago único.",
        );
      }
      throw err;
    }
    // v3 — la recarga automática queda activada ACÁ, con el plan que se está contratando. Se
    // hace antes de que exista el cobro a propósito: el worker exige tarjeta Y consentimiento,
    // así que no puede cobrar nada hasta que la tarjeta quede registrada, y si el cliente
    // abandona a mitad del registro no queda una autorización a medias cobrando.
    const ar = await this.activarRecargaAlPagar({
      organizationId: ctx.organizationId,
      planCode: plan.code,
      brand: brandOf(org).key,
      pedido: parsed.data.autoRecharge,
      actorId: ctx.userId,
    });
    await this.prisma.withTenant(ctx.organizationId, (tx) => tx.auditLog.create({ data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "billing.subscription_start", entityType: "subscription", after: { planCode: plan.code, interval: parsed.data.billingInterval, autoRecharge: ar.activada } } }));
    return { url: reg.url, token: reg.token, autoRecharge: ar };
  }

  /** Tras volver del registro de tarjeta: si quedó registrada, guarda el medio y COBRA el primer período. */
  @Post("subscription/confirm-card")
  async subscriptionConfirmCard(@Body() body: unknown) {
    const ctx = requirePermission("billing:write");
    const parsed = z.object({ token: z.string().min(6) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("token requerido");
    const cfg = await this.flowCfg();
    const st = await flowRegisterStatus(cfg, parsed.data.token);
    if (!st.registered) return { registered: false };
    const sub = await this.prisma.admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } });
    if (!sub?.providerCustomerRef) throw new BadRequestException("No hay suscripción iniciada");
    const plan = await this.prisma.admin.plan.findUnique({ where: { id: sub.planId } });
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId } });
    const currency = org?.currency ?? "CLP";
    const amount = plan ? this.subAmount(plan, sub.interval, currency, org, sub) : 0;
    // Guarda el medio de pago (solo token/brand/last4 — nunca datos de tarjeta).
    //
    // REUTILIZA el que ya exista para esta tarjeta: volver de Flow dos veces con el mismo
    // token —un refresh de la pantalla de retorno alcanza— creaba una fila nueva cada vez,
    // todas con `isDefault: true`. Dos medios de pago "por defecto" para la misma tarjeta
    // dejan la pantalla de cobros mostrando lo que salga primero y ensucian el historial.
    const pm =
      (await this.prisma.admin.paymentMethod.findFirst({ where: { organizationId: ctx.organizationId, provider: "flow", providerRef: sub.providerCustomerRef } })) ??
      (await this.prisma.admin.paymentMethod.create({ data: { organizationId: ctx.organizationId, provider: "flow", kind: "card", brand: st.brand, last4: st.last4, providerRef: sub.providerCustomerRef, isDefault: true } }));
    await this.prisma.admin.subscription.update({ where: { id: sub.id }, data: { paymentMethodId: pm.id, nextChargeAt: new Date() } });
    // Primer cobro (collect). El worker aplica el resultado por reconciliación.
    //
    // Si el cliente vuelve dos veces de Flow con el mismo token, la reserva atómica del
    // cobro impide el segundo cargo: se le responde que su pago ya se está procesando en vez
    // de cobrarle el primer mes dos veces.
    const cobro = await this.startCollect(ctx.organizationId, sub.id, sub.providerCustomerRef, amount, currency, plan?.name ?? "Plan", sub.interval, "auto", 1);
    return { registered: true, charging: cobro.cobrado, alreadyInFlight: !cobro.cobrado };
  }

  /** Pago MANUAL del monto adeudado (dentro de la ventana de 48 h o estando suspendido). */
  @Post("subscription/manual-pay")
  async subscriptionManualPay() {
    const ctx = requirePermission("billing:write");
    const sub = await this.prisma.admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } });
    if (!sub?.providerCustomerRef) throw new BadRequestException("No hay suscripción con medio de pago");
    const plan = await this.prisma.admin.plan.findUnique({ where: { id: sub.planId } });
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId } });
    const currency = org?.currency ?? "CLP";
    const amount = plan ? this.subAmount(plan, sub.interval, currency, org, sub) : 0;
    const cobro = await this.startCollect(ctx.organizationId, sub.id, sub.providerCustomerRef, amount, currency, plan?.name ?? "Plan", sub.interval, "manual", (sub.retriesDone ?? 0) + 1);
    // Dos clics en "Pagar ahora" eran dos cargos a la tarjeta por el mismo mes. Ahora el
    // segundo no cobra y se le dice la verdad: su pago está en curso.
    if (!cobro.cobrado) return { ok: true, amount, alreadyInFlight: true, message: "Tu pago ya se está procesando; en unos minutos verás el resultado." };
    return { ok: true, amount, alreadyInFlight: false };
  }

  /** Cancelar: sigue activa hasta el fin del período pagado y ahí se suspende. */
  @Post("subscription/cancel")
  async subscriptionCancel() {
    const ctx = requirePermission("billing:write");
    const sub = await this.prisma.admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } });
    if (!sub) throw new BadRequestException("Sin suscripción");
    await this.prisma.admin.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: true } });
    await this.prisma.withTenant(ctx.organizationId, (tx) => tx.auditLog.create({ data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "billing.subscription_cancel", entityType: "subscription", entityId: sub.id } }));
    return { ok: true, activeUntil: sub.periodEnd };
  }

  /** Reactivar antes del fin del período: quita la cancelación. */
  @Post("subscription/reactivate")
  async subscriptionReactivate() {
    const ctx = requirePermission("billing:write");
    const sub = await this.prisma.admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } });
    if (!sub) throw new BadRequestException("Sin suscripción");
    await this.prisma.admin.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: false } });
    return { ok: true };
  }

  /**
   * v3 — CAMBIAR DE PLAN PARA EL PRÓXIMO PERÍODO.
   *
   * No cambia nada del período ya pagado: el cliente usa lo que compró hasta el final. El cobro
   * de la renovación es el primero del plan nuevo, y el motor ya lo cobra a su precio y por sus
   * días (`buildEngineSub` resuelve el plan efectivo); el cambio se COMPROMETE solo si ese
   * cobro entra.
   *
   * Mandar el plan en el que ya está CANCELA el cambio pendiente. Es la forma natural de
   * deshacerlo desde la pantalla, sin un segundo endpoint que haya que descubrir.
   */
  @Put("subscription/next-plan")
  async subscriptionNextPlan(@Body() body: unknown) {
    const ctx = requirePermission("billing:write");
    const parsed = z.object({ planCode: z.string().min(1).max(60) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("Falta el plan al que quieres cambiarte.");
    const admin = this.prisma.admin;
    const sub = await admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } });
    if (!sub) throw new BadRequestException("Sin suscripción");

    // SOLO los planes que están a la venta hoy. Aceptar cualquier código dejaría a un cliente
    // pasarse a un plan retirado —o al de la otra marca— escribiendo el código a mano.
    const enVenta = await planesDePrepagoEnVenta(admin as never);
    const destino = enVenta?.planes.find((p) => p.code === parsed.data.planCode);
    if (!destino) {
      const codigos = (enVenta?.planes ?? []).map((p) => p.code).join(", ") || "ninguno";
      throw new BadRequestException(`Ese plan no está disponible. Planes que puedes contratar: ${codigos}.`);
    }

    const planActual = await admin.plan.findUnique({ where: { id: sub.planId }, select: { code: true } });
    const vuelveAlSuyo = planActual?.code === destino.code;

    const org = await admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } });
    const prev = (org?.settings as Record<string, unknown> | null) ?? {};
    const next = { ...prev };
    if (vuelveAlSuyo) delete next.nextPlanCode;
    else next.nextPlanCode = destino.code;
    await admin.organization.update({ where: { id: ctx.organizationId }, data: { settings: next as object } });
    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.auditLog.create({
        data: {
          organizationId: ctx.organizationId,
          actorType: "user",
          actorId: ctx.userId,
          action: "billing.next_plan",
          entityType: "subscription",
          entityId: sub.id,
          before: { planCode: planActual?.code ?? null, pedidoAntes: (prev.nextPlanCode as string) ?? null },
          after: { nextPlanCode: vuelveAlSuyo ? null : destino.code } as object,
        },
      }),
    );
    return {
      ok: true,
      /** `null` = se canceló el cambio y sigue en su plan. */
      nextPlanCode: vuelveAlSuyo ? null : destino.code,
      /** Desde cuándo rige: el período pagado no se toca. */
      desde: sub.periodEnd,
      diasDelProximoPeriodo: diasDelPeriodo(destino),
    };
  }

  /** Historial de cobros (intentos) + comprobantes. */
  @Get("subscription/history")
  async subscriptionHistory() {
    const ctx = requireContext();
    const [attempts, invoices, sub] = await Promise.all([
      this.prisma.admin.paymentAttempt.findMany({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" }, take: 50 }),
      this.prisma.withTenant(ctx.organizationId, (tx) => tx.invoice.findMany({ orderBy: { createdAt: "desc" }, take: 50 })),
      this.prisma.admin.subscription.findFirst({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" } }),
    ]);
    return {
      subscription: sub ? { status: sub.status, interval: sub.interval, periodEnd: sub.periodEnd, nextChargeAt: sub.nextChargeAt, cancelAtPeriodEnd: sub.cancelAtPeriodEnd } : null,
      attempts: attempts.map((a) => ({ id: a.id, amount: Number(a.amount), currency: a.currency, kind: a.kind, status: a.status, reason: a.reason, createdAt: a.createdAt })),
      invoices: invoices.map((i) => ({ number: i.number, amountDue: Number(i.amountDue), currency: i.currency, status: i.status, paidAt: i.paidAt, createdAt: i.createdAt })),
    };
  }

  /**
   * Inicia un cobro (collect) y registra el intento PENDIENTE; el worker aplica el resultado.
   *
   * UN COBRO A LA VEZ: la reserva es atómica (cerrojo + alta del intento en una transacción),
   * así que dos clics en "Pagar ahora" —o el reintento de un fetch— no pueden convertirse en
   * dos cargos a la misma tarjeta por el mismo mes. Si ya había uno en vuelo devuelve
   * `enVuelo` y NO cobra; el llamador le dice al cliente que su pago se está procesando.
   */
  private async startCollect(organizationId: string, subId: string, customerRef: string, amount: number, currency: string, planName: string, interval: string, kind: "auto" | "manual", attemptNumber: number): Promise<{ cobrado: boolean; enVuelo?: string }> {
    const cfg = await this.flowCfg();
    const commerceOrder = `${PREFIJO_ORDEN_SUSCRIPCION}${subId}-${Date.now()}`;
    // F1/B2 — asunto y retorno por marca del tenant (no el panel de TuBot fijo).
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId }, select: { brand: true } });
    const brand = brandOf(org);
    const reserva = await reservarCobro(this.prisma.admin, { organizationId, subscriptionId: subId, commerceOrder, amount, currency, kind, attemptNumber });
    if (!reserva.reservado) return { cobrado: false, enVuelo: reserva.enVuelo.commerceOrder };
    const r = await flowCollect(cfg, { customerId: customerRef, commerceOrder, subject: `${brand.paymentSubjectPrefix} · Plan ${planName} (${interval === "yearly" ? "anual" : "mensual"})`, amount, currency, urlConfirmation: `${getEnv().API_URL}/billing/webhooks/flow`, urlReturn: billingReturnUrls(org).home });
    await this.prisma.admin.paymentAttempt.updateMany({ where: { commerceOrder }, data: { providerRef: r.token ?? undefined, status: r.ok ? "pending" : "failed", reason: r.reason ?? undefined } });
    return { cobrado: true };
  }

  /**
   * Las condiciones de cobro que se le explican al cliente en Cobros (cuánto duran los créditos,
   * la recarga automática, la cortesía, el aviso de renovación). Salen de las MISMAS constantes
   * que hacen cumplir esas reglas: ver `condiciones.ts`.
   */
  @Get("condiciones")
  async condiciones() {
    requireContext();
    return condicionesDeCobro(await readAiModelPolicy());
  }

  /** Bolsa de mensajes del tenant: saldo, incluido y paquetes disponibles. */
  @Get("wallet")
  async wallet() {
    const ctx = requireContext();
    // A4 — solo los sobres de la MARCA del tenant (sin filtro = fuga de packs/pricing de la otra marca).
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true } });
    const brand = brandOf(org).key;
    // Y solo los del MODELO de la cuenta (auditoría sim 250): a una cuenta V2 (debita
    // conversaciones) se le ofrecían también los sobres de MENSAJES al mismo precio —
    // compraba el producto equivocado hacia una bolsa que su plan no consume.
    // CRE 2: y con Créditos IA, los packs de CRÉDITOS. Sin esta rama, a un cliente de
    // créditos se le ofrecerían sobres de PLANTILLAS — el mismo error que se arregló para
    // las cuentas V2, con el mismo resultado: compra saldo que su plan no consume.
    const feats = await this.activePlanFeatures(ctx.organizationId);
    const type =
      feats.aiCreditsWallet === true ? "credit" : feats.conversationDebitsWallet === true ? "conversation" : "message";
    const [wallet, packages] = await Promise.all([
      this.prisma.withTenant(ctx.organizationId, (tx) => tx.messageWallet.findUnique({ where: { organizationId: ctx.organizationId } })),
      this.prisma.admin.messagePackage.findMany({ where: { active: true, brand, type }, orderBy: { order: "asc" } }),
    ]);
    const balance = wallet?.balance ?? 0;
    const included = wallet?.includedPerPeriod ?? 0;
    // v3 — CON CRÉDITOS SE OFRECE UNA SOLA RECARGA: la del plan del cliente. El catálogo ya no
    // tiene packs de volumen entre los que elegir, y las otras dos recargas que hay son de
    // otros planes: mostrarlas es ofrecerle comprar algo que el servidor va a rechazar (o, si
    // no lo rechazara, los mismos 400 créditos a otro precio). `null` = está en la prueba y lo
    // que le corresponde es contratar un plan, no recargar.
    const mia = type === "credit" ? await recargaDelPlan(ctx.organizationId, brand) : null;
    const barata = type === "credit" ? await recargaMasBarata(brand) : null;
    const lista =
      type === "credit"
        ? mia
          ? [{ code: mia.code, name: mia.name, credits: mia.credits, priceClp: mia.priceClp, priceUsd: mia.priceUsd }]
          : []
        : ((bonos) =>
            packages.map((p, i) => ({
              code: p.code,
              name: p.name,
              credits: p.credits,
              priceClp: p.priceClp,
              priceUsd: Number(p.priceUsd),
              bonoPct: bonos[i],
            })))(bonoDePacks(packages.map((p) => ({ credits: p.credits, priceClp: Number(p.priceClp) }))));
    return {
      balance,
      included,
      // % restante sobre el incluido del período (para la barra y los avisos 80/100).
      remainingPct: included > 0 ? Math.max(0, Math.round((balance / included) * 100)) : null,
      // El BONO ya no se calcula para créditos: las tres recargas son de 400 y lo único que
      // cambia es el precio, así que un «+40%» ahí mandaría al cliente a cambiar de PLAN
      // creyendo que se lleva más créditos. En los packs legados sigue como estaba.
      packages: lista,
      /** v3 — la recarga de su plan, o `null` si está en la prueba. */
      recarga: mia,
      /**
       * v3 — si existe una recarga MÁS BARATA por crédito en otro plan, va acá para poder
       * decirle «con el Trimestral tu recarga costaría $24.990». Se omite si la suya ya es la
       * mejor: ofrecerle cambiarse a lo mismo es ruido.
       */
      recargaMasBarata: barata && mia && barata.recarga.code !== mia.code ? { ...barata.recarga, planName: barata.planName } : null,
    };
  }

  /** Inicia el checkout de cambio de plan (mock en dev, Stripe en prod). */
  @Post("checkout")
  async checkout(@Body() body: unknown) {
    const ctx = requirePermission("billing:write");
    const parsed = z
      .object({ planCode: z.string(), couponCode: z.string().max(40).optional(), billingInterval: z.enum(["monthly", "yearly"]).optional(), autoRecharge: AUTO_RECARGA_EN_EL_PAGO.optional() })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("planCode requerido");
    const plan = await this.prisma.admin.plan.findUnique({ where: { code: parsed.data.planCode } });
    if (!plan || !plan.active) throw new BadRequestException("Plan no disponible");
    // FUSIBLE anti-prueba-eterna: contratar un plan costo 0 activaría la org sin
    // pago (escapando del ciclo de 7 días). El free solo existe en el registro.
    if (this.isFreePlan(plan)) throw new BadRequestException("Ese plan no es contratable — elige un plan de pago");
    await this.assertPlanBrand(ctx.organizationId, plan);

    const org = await this.prisma.withTenant(ctx.organizationId, (tx) => tx.organization.findUnique({ where: { id: ctx.organizationId } }));
    const currency = org?.currency ?? "CLP";
    // Cadencia elegida: anual solo si el plan tiene precio anual configurado.
    const wantYearly = parsed.data.billingInterval === "yearly";
    const yearlyPrice = currency === "CLP" ? Number(plan.priceClpYearly ?? 0) : Number(plan.priceUsdYearly ?? 0);
    if (wantYearly && yearlyPrice <= 0) throw new BadRequestException("Este plan no tiene precio anual configurado");
    const useYearly = wantYearly && yearlyPrice > 0;
    const interval = useYearly ? "yearly" : "monthly";
    const baseAmount = useYearly ? yearlyPrice : currency === "CLP" ? Number(plan.priceClp) : Number(plan.priceUsd);
    // Facturables a medida del tenant (plan "desde"): se suman a la base (el cupón solo
    // descuenta la base, no los facturables).
    const billablesTotal = this.readBillables(org).reduce((a, b) => a + b.amount, 0);
    const applied = await this.applyCoupon(parsed.data.couponCode, baseAmount, currency);
    const listAmount = baseAmount + billablesTotal;
    const amount = applied.amount + billablesTotal;
    const user = await this.prisma.admin.user.findUnique({ where: { id: ctx.userId }, select: { email: true } });
    const settings = await this.paymentSettings.get();
    const preferred = (org?.settings as any)?.paymentProvider as string | undefined; // proveedor asignado al tenant
    const provider = createPaymentProvider(settings, currency, preferred);
    // Lemon Squeezy: la variante anual es otra (el precio lo fija LS server-side).
    const feats = (plan.features as any) ?? {};
    const variantId = useYearly ? (feats.lsVariantIdYearly ?? feats.lsVariantId) : feats.lsVariantId;
    const brand = brandOf(org);
    // Retornos POR MARCA: TuBot → /billing (como hoy); Conversia → /cobros?pago=ok|cancelado.
    const back = billingReturnUrls(org);
    const session = await provider.createCheckout({
      organizationId: ctx.organizationId,
      planCode: plan.code,
      amount,
      currency,
      email: user?.email,
      interval,
      variantId: variantId ? String(variantId) : undefined,
      brandSubjectPrefix: brand.paymentSubjectPrefix,
      successUrl: back.success,
      cancelUrl: back.cancel,
    });
    // Cuenta la redención sólo cuando el checkout se creó bien (no en validaciones fallidas).
    if (applied.coupon) {
      await this.prisma.admin.coupon.update({ where: { id: applied.coupon.id }, data: { timesRedeemed: { increment: 1 } } });
    }
    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "billing.checkout", entityType: "plan", entityId: plan.id, after: { planCode: plan.code, provider: session.provider, couponCode: applied.coupon?.code ?? null, amount, interval } },
      }),
    );
    // v3 — mismo criterio que `subscription/start`: la casilla de recarga automática se
    // materializa acá, con el plan que se está contratando. El pago único no deja tarjeta
    // guardada, así que de hecho no va a poder cobrar nada hasta que el cliente registre una —
    // pero el consentimiento queda asentado con el texto que vio, que es lo que importa.
    const arCheckout = await this.activarRecargaAlPagar({
      organizationId: ctx.organizationId,
      planCode: plan.code,
      brand: brand.key,
      pedido: parsed.data.autoRecharge,
      actorId: ctx.userId,
    });
    return { ...session, mock: session.provider === "mock", listAmount, amount, interval, couponCode: applied.coupon?.code ?? null, autoRecharge: arCheckout };
  }

  /** Compra de un PAQUETE de mensajes: checkout por el precio del paquete. */
  @Post("buy-package")
  async buyPackage(@Body() body: unknown) {
    const ctx = requirePermission("billing:write");
    const parsed = z.object({ code: z.string().max(60) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("code requerido");
    const pkg = await this.prisma.admin.messagePackage.findUnique({ where: { code: parsed.data.code } });
    if (!pkg || !pkg.active) throw new BadRequestException("Paquete no disponible");
    const org = await this.prisma.withTenant(ctx.organizationId, (tx) => tx.organization.findUnique({ where: { id: ctx.organizationId } }));
    // Catálogo por MARCA (auditoría sim 250): un pack con marca solo lo compra una org de
    // esa marca (una org Conversia no debe ver/comprar packs TuBot ni viceversa). Un pack
    // sin marca es común a ambas (compat con el catálogo actual de TuBot).
    if (pkg.brand && pkg.brand !== brandOf(org).key) throw new BadRequestException("Paquete no disponible");
    // Y por UNIDAD. Los packs de conversación y los de Créditos IA acreditan el MISMO
    // bucket de lotes (`isLotPack`), así que vender uno de la unidad equivocada regala
    // saldo: el pack de créditos da 420 unidades por $24.990 ($59,5 cada una) y el de
    // conversaciones 100 por $21.900 ($219 cada una). Un cliente que cobra por
    // CONVERSACIÓN comprando el de créditos se llevaba 420 conversaciones por $24.990 en
    // vez de ~$92.000 — y tras el go-live, con sus propios packs apagados, era el único
    // comprable por API. La pantalla ya filtra por tipo (`GET /billing/wallet`), pero eso
    // es la UI: el endpoint aceptaba el código igual.
    if (isLotPack(pkg.type)) {
      const unidad = await packUnitForOrg(ctx.organizationId);
      if (pkg.type !== unidad) throw new BadRequestException("Ese paquete no corresponde a tu plan");
      // v3 — Y SI ES UNA RECARGA DE CRÉDITOS, TIENE QUE SER LA DE SU PLAN. Cada plan tiene la
      // suya a su precio ($34.990 el Mensual y el Bimestral, $24.990 el Trimestral), así que
      // sin esto un cliente del Mensual pide la del Trimestral por API y se lleva los mismos
      // 400 créditos por $10.000 menos. Es el mismo agujero que tenían los packs viejos, con
      // otra forma. Acá es donde se emite el checkout, o sea donde hay que cerrarlo.
      if (pkg.type === "credit") {
        const mia = await recargaDelPlan(ctx.organizationId, brandOf(org).key);
        const v = esLaRecargaDelCliente({ codigo: pkg.code, montoClp: Number(pkg.priceClp), recarga: mia });
        if (!v.ok) throw new BadRequestException(explicarRecargaInvalida(v.motivo, mia));
      }
    }
    const currency = org?.currency ?? "CLP";
    const amount = currency === "CLP" ? pkg.priceClp : Number(pkg.priceUsd);
    const user = await this.prisma.admin.user.findUnique({ where: { id: ctx.userId }, select: { email: true } });
    const settings = await this.paymentSettings.get();
    const preferred = (org?.settings as any)?.paymentProvider as string | undefined;
    const provider = createPaymentProvider(settings, currency, preferred);
    const brand = brandOf(org);
    const session = await provider.createCheckout({
      organizationId: ctx.organizationId,
      planCode: `pkg:${pkg.code}`, // el webhook detecta el prefijo y acredita el paquete
      amount,
      currency,
      email: user?.email,
      interval: "monthly",
      brandSubjectPrefix: brand.paymentSubjectPrefix,
      // TuBot → /settings/plan (como hoy); Conversia → /cobros (su única pantalla de dinero).
      successUrl: billingReturnUrls(org).packagesSuccess,
      cancelUrl: billingReturnUrls(org).packagesCancel,
    });
    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.auditLog.create({ data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "billing.buy_package", entityType: "package", entityId: pkg.code, after: { amount, provider: session.provider } } }),
    );
    return { ...session, mock: session.provider === "mock", amount, code: pkg.code };
  }

  /**
   * v3 (§5) — DEJA LA RECARGA AUTOMÁTICA ACTIVADA AL PAGAR, con consentimiento explícito.
   *
   * La casilla va PRE-MARCADA en la pantalla (decisión del dueño, §8 D6: es legal si el texto
   * es explícito, el monto y el tope están a la vista y se confirma por correo). Pero
   * «pre-marcada» es una decisión de la PANTALLA: acá no se infiere nada. Si la petición no
   * trae `autoRecharge.enabled === true`, no se activa. Un cliente que llama la API a mano, o
   * una pantalla con un bug, no pueden terminar autorizando cobros a una tarjeta por omisión.
   *
   * El tope son `RECARGAS_POR_DEFECTO` recargas DEL PLAN QUE SE ESTÁ CONTRATANDO, no del que
   * tiene ahora: viene de la prueba o de otro plan, y el precio de la recarga cambia con el
   * plan ($69.980 en el Mensual y el Bimestral, $49.980 en el Trimestral).
   *
   * Se guarda el TEXTO que se le mostró y su versión: lo que autoriza el cobro es qué decía la
   * casilla, y el texto cambia. Un `consentAt` suelto solo dice que dijo sí a algo.
   */
  private async activarRecargaAlPagar(input: {
    organizationId: string;
    planCode: string;
    brand: string;
    pedido?: { enabled: boolean; consentTextVersion?: string };
    actorId: string;
  }): Promise<{ activada: boolean; topeMensualClp: number | null }> {
    if (input.pedido?.enabled !== true) return { activada: false, topeMensualClp: null };
    const recarga = await recargaDeUnPlan(input.planCode, input.brand);
    // Sin recarga para ese plan no hay nada que autorizar, y guardar `enabled: true` dejaría una
    // autorización apuntando al vacío que el día que se siembre la recarga empezaría a cobrar.
    if (!recarga) return { activada: false, topeMensualClp: null };

    const topeMensualClp = topeMensualPorDefecto(recarga.priceClp);
    const texto = textoDeConsentimiento({
      recarga,
      topeClp: topeMensualClp,
      umbralCreditos: AUTO_RECARGA_DEFAULTS.umbralCreditos,
      recargasDelTope: RECARGAS_POR_DEFECTO,
    });
    const org = await this.prisma.admin.organization.findUnique({ where: { id: input.organizationId }, select: { settings: true } });
    const prev = (org?.settings as Record<string, unknown> | null) ?? {};
    const autoRecharge = {
      enabled: true,
      thresholdRemaining: AUTO_RECARGA_DEFAULTS.umbralCreditos,
      packCode: recarga.code,
      monthlyCapClp: topeMensualClp,
      consentAt: new Date().toISOString(),
      consentBy: input.actorId,
      consentText: texto,
      consentTextVersion: input.pedido.consentTextVersion ?? VERSION_TEXTO_CONSENTIMIENTO,
    };
    await this.prisma.admin.organization.update({
      where: { id: input.organizationId },
      data: { settings: { ...prev, autoRecharge } as object },
    });
    await this.prisma.withTenant(input.organizationId, (tx) =>
      tx.auditLog.create({
        data: {
          organizationId: input.organizationId,
          actorType: "user",
          actorId: input.actorId,
          action: "billing.auto_recharge_consent",
          entityType: "organization",
          entityId: input.organizationId,
          after: autoRecharge as object,
        },
      }),
    ).catch(() => undefined);
    return { activada: true, topeMensualClp };
  }

  /**
   * v3 — LA COMPRA SIN CUENTA QUEDÓ PAGADA: se marca y se le manda el enlace.
   *
   * Idempotente por el propio estado: el `where` exige que siga `PENDING`, así que un segundo
   * aviso de la pasarela —que los reenvía— no vuelve a mandar el correo. El sello del webhook ya
   * protege por token; esto protege además si llegara por otro camino.
   *
   * El correo es la ÚNICA forma que tiene la persona de volver: pagó y todavía no existe una
   * cuenta donde mostrarle nada. Si el envío falla, la compra queda pagada igual (su plata está
   * registrada) y el recordatorio de 24 h lo reintenta.
   */
  private async marcarCompraPagada(token: string, provider: string, providerRef: string): Promise<void> {
    const ahora = new Date();
    const r = await this.prisma.admin.pendingPurchase.updateMany({
      where: { token, status: "PENDING" },
      data: { status: "PAID", paidAt: ahora, provider, providerSessionId: providerRef },
    });
    if (r.count !== 1) return; // ya estaba marcada: no se reenvía nada
    const compra = await this.prisma.admin.pendingPurchase.findUnique({
      where: { token },
      select: { email: true, phone: true, planCode: true, amountClp: true, commerceOrder: true, ctwaClid: true, vertical: true, fbclid: true, fbc: true, ref: true },
    });
    if (!compra) return;
    // L2 — si la compra trae el `ref` del bot vendedor, la venta se cierra en su conversación: queda
    // «pagado» (dispara el flujo del tenant vendedor). Best-effort: la plata ya está registrada.
    const origen = await origenDelRef(this.prisma.admin, compra.ref).catch(() => null);
    if (origen) {
      await etiquetarConversacionPagada(this.prisma.admin, this.queues, origen, { referencia: compra.commerceOrder, montoClp: compra.amountClp, pagadoEn: ahora.toISOString() }).catch((e) =>
        console.error(`✖ No se pudo etiquetar la venta ${compra.commerceOrder}:`, (e as Error).message?.slice(0, 160)),
      );
    }
    const plan = await this.prisma.admin.plan.findUnique({ where: { code: compra.planCode }, select: { name: true } });
    const web = getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL;
    const enlace = `${web}/registro?purchase=${token}`;
    await sendEmail({
      to: compra.email,
      subject: "Tu pago está listo — crea tu cuenta de Conversia",
      html:
        `<p>Recibimos tu pago del plan <b>${plan?.name ?? compra.planCode}</b> ` +
        `($${compra.amountClp.toLocaleString("es-CL")}).</p>` +
        `<p>Para empezar, crea tu cuenta acá:</p>` +
        `<p><a href="${enlace}">${enlace}</a></p>` +
        `<p>El enlace sirve una sola vez y vence en ${DIAS_PARA_RECLAMAR} días. ` +
        `Si no lo usas, escríbenos y te devolvemos tu plata.</p>`,
    }).catch(() => undefined);
    // Atribución (M1): el `Purchase` por CAPI se dispara acá, con el `commerceOrder` como
    // `event_id` (único, y lo que hace el evento deduplicable contra el del navegador), el
    // `fbc` reconstruido del `fbclid` que trajo el checkout y el `ctwa_clid` de las compras que
    // vienen del chat.
    await this.emitPurchaseEvent({
      commerceOrder: compra.commerceOrder,
      amountClp: compra.amountClp,
      email: compra.email,
      phone: compra.phone,
      vertical: compra.vertical,
      // El `fbc` armado en el navegador manda: lleva el timestamp del CLIC. El respaldo desde
      // el `fbclid` usa la hora del pago, que es la hora equivocada —Meta lo acepta igual y la
      // coincidencia baja sin un solo error— pero es mejor que no mandar identificador.
      fbc: compra.fbc ?? (compra.fbclid ? fbcDesdeFbclid(compra.fbclid, ahora.getTime()) : null),
      ctwaClid: compra.ctwaClid,
    }).catch(() => undefined);
  }

  /**
   * M1 — EL `Purchase` DE UNA COMPRA PAGADA SIN CUENTA.
   *
   * Este es el único momento en que se sabe que una compra sin cuenta se pagó: después, o la
   * persona se registra (y ahí el evento sería el de su cuenta, con otra fecha) o no se registra
   * nunca y la venta no le enseñaría nada a la campaña — que es justo la venta que hay que
   * recuperar.
   *
   * Va por el camino SIN cuenta: no hay organización todavía, así que la identidad es el correo
   * y el teléfono del comprador y la idempotencia es el `commerceOrder`, que además es el
   * `event_id` con que Meta deduplica.
   */
  private async emitPurchaseEvent(compra: {
    commerceOrder: string;
    amountClp: number;
    email: string;
    phone?: string | null;
    vertical?: string | null;
    fbc?: string | null;
    ctwaClid: string | null;
  }): Promise<void> {
    await informarCompraSinCuenta(this.queues, compra);
  }

  /**
   * L2 — el primer pago de una cuenta que vino del bot vendedor: etiqueta «pagado» su conversación de
   * origen y guarda el pago en `acquisition`. Una cuenta que ya tenía el pago guardado (pagó antes de
   * registrarse, o es una renovación) no vuelve a etiquetar nada.
   */
  private async cerrarVentaAtribuida(organizationId: string, pago: PagoAtribuido): Promise<void> {
    const admin = this.prisma.admin;
    const org = await admin.organization.findUnique({ where: { id: organizationId }, select: { acquisition: true } });
    const a = (org?.acquisition ?? null) as (Partial<OrigenDelRef> & { pago?: unknown }) | null;
    if (!a?.ref || !a.vendedorOrgId || !a.conversationId || a.pago) return;
    const origen: OrigenDelRef = {
      ref: a.ref,
      vendedorOrgId: a.vendedorOrgId,
      conversationId: a.conversationId,
      contactId: a.contactId ?? null,
      campaignId: a.campaignId ?? null,
      refCreadoEn: a.refCreadoEn ?? "",
    };
    await admin.organization.update({ where: { id: organizationId }, data: { acquisition: adquisicionNueva(a, origen, { pago }) as object } });
    await etiquetarConversacionPagada(admin, this.queues, origen, pago);
  }

  /** Valida un cupón y calcula el monto con descuento. No incrementa la redención. */
  private async applyCoupon(code: string | undefined, amount: number, currency: string) {
    if (!code) return { amount, coupon: null as null | { id: string; code: string } };
    const coupon = await this.prisma.admin.coupon.findUnique({ where: { code: code.trim().toUpperCase() } });
    if (!coupon || !coupon.active) throw new BadRequestException("Cupón inválido");
    if (coupon.expiresAt && coupon.expiresAt < new Date()) throw new BadRequestException("Cupón expirado");
    if (coupon.maxRedemptions != null && coupon.timesRedeemed >= coupon.maxRedemptions) throw new BadRequestException("Cupón agotado");
    if (coupon.discountType === "FIXED" && coupon.currency && coupon.currency !== currency) {
      throw new BadRequestException("Cupón no válido para esta moneda");
    }
    const value = Number(coupon.discountValue);
    const discounted = coupon.discountType === "PERCENT" ? amount * (1 - value / 100) : amount - value;
    return { amount: Math.max(0, Math.round(discounted)), coupon: { id: coupon.id, code: coupon.code } };
  }

  /**
   * Idempotencia de webhooks: registra (provider, eventId) de forma atómica.
   * Devuelve true si el evento YA se procesó (no volver a activar/facturar).
   */
  private async alreadyProcessed(provider: string, eventId: string, type?: string): Promise<boolean> {
    try {
      await this.prisma.admin.webhookEvent.create({ data: { provider, eventId, type } });
      return false;
    } catch (e: any) {
      if (e?.code === "P2002") return true; // violación de unique → ya procesado
      throw e;
    }
  }

  /**
   * Sello de idempotencia que SE SUELTA si el trabajo falla.
   *
   * El sello se escribe en su propia transacción, antes de acreditar. Si la acreditación
   * fallaba —una colisión del número de factura, un blip de la base, una tabla a medio
   * migrar— el handler devolvía 500, la pasarela reintentaba y el reintento se deduplicaba
   * contra el sello ya escrito: **pago cobrado, cero créditos, cero factura, cero rastro y
   * sin alerta**. El cliente paga y no recibe nada, y nadie se entera.
   *
   * Borrando el sello antes de propagar el error, el reintento de la pasarela vuelve a
   * intentarlo de verdad. No puede acreditar dos veces: la acreditación tiene su propia
   * idempotencia por el `refId` del pago, dentro de la misma transacción que escribe el lote.
   */
  private async conSello(provider: string, eventId: string, type: string, trabajo: () => Promise<void>): Promise<boolean> {
    if (await this.alreadyProcessed(provider, eventId, type)) return false;
    try {
      await trabajo();
      return true;
    } catch (e) {
      await this.prisma.admin.webhookEvent.deleteMany({ where: { provider, eventId } }).catch(() => undefined);
      throw e;
    }
  }

  /**
   * Confirmación mock del checkout: activa la suscripción y emite factura
   * pagada. En producción esto lo hace el webhook del proveedor (Stripe).
   */
  @Post("mock-confirm")
  async mockConfirm(@Body() body: unknown) {
    // Activa plan/pack SIN cobrar: exige permiso de facturación como el checkout real
    // (auditoría §3.5/§9.5 — antes bastaba con tener sesión, cualquier rol).
    const ctx = requirePermission("billing:write");
    const parsed = z.object({ planCode: z.string(), billingInterval: z.enum(["monthly", "yearly"]).optional() }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("planCode requerido");
    // SEGURIDAD (hallazgo sim 200, 2026-10-17 + auditoría §9.5): el guard solo miraba
    // Stripe y después dependía de poder LEER la configuración de pasarelas — si esa
    // lectura fallaba, el endpoint quedaba ABIERTO en producción y cualquier tenant se
    // activaba planes/packs gratis. Ahora en producción se bloquea SIEMPRE salvo
    // interruptor explícito (BILLING_MOCK_ENABLED=true), y aun con el interruptor se
    // bloquea si hay pasarela real configurada o si no se puede verificar (fail-closed).
    if (getEnv().NODE_ENV === "production") {
      if (!getEnv().BILLING_MOCK_ENABLED) {
        throw new BadRequestException("Confirmación mock deshabilitada en producción");
      }
      let gw: { flow?: unknown; lemonSqueezy?: unknown };
      try {
        gw = await this.paymentSettings.get();
      } catch {
        throw new BadRequestException("Confirmación mock deshabilitada: no se pudo verificar la configuración de pasarelas");
      }
      if (getEnv().STRIPE_SECRET_KEY || gw.flow || gw.lemonSqueezy) {
        throw new BadRequestException("Confirmación mock deshabilitada: hay pasarela real configurada");
      }
    }
    // FRONTERA DE MARCAS (auditoría 17-oct-2026): mock-confirm toma el código del
    // cliente y saltaba los checks de checkout/buy-package → validar aquí también.
    const code = parsed.data.planCode;
    if (code.startsWith("pkg:")) {
      const pkg = await this.prisma.admin.messagePackage.findUnique({ where: { code: code.slice(4) } });
      if (!pkg || !pkg.active) throw new BadRequestException("Paquete no disponible");
      const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true } });
      if (pkg.brand && pkg.brand !== brandOf(org).key) throw new BadRequestException("Paquete no disponible");
    } else if (!code.startsWith("setup:")) {
      const plan = await this.prisma.admin.plan.findUnique({ where: { code } });
      if (!plan || !plan.active) throw new BadRequestException("Plan no disponible");
      await this.assertPlanBrand(ctx.organizationId, plan);
    }
    // providerRef determinístico por día: el dedup de creditPackage descansa en el ref
    // (los webhooks reales siempre traen uno). Sin esto, dos clics en "ya pagué" (mock)
    // acreditaban el pack DOS veces (hallazgo sim 200: lotes=2/800 tras doble confirm).
    const mockRef = `mock:${ctx.organizationId}:${parsed.data.planCode}:${new Date().toISOString().slice(0, 10)}`;
    await this.activateOrCredit(ctx.organizationId, parsed.data.planCode, "mock", mockRef, parsed.data.billingInterval ?? "monthly");
    return { ok: true, planCode: parsed.data.planCode, note: "Pago simulado (dev). En producción lo confirma el webhook de la pasarela." };
  }

  /** Webhook de Stripe (firmado): activa/renueva la suscripción al confirmarse el pago. */
  @Post("webhooks/stripe")
  async stripeWebhook(@Req() req: Request & { rawBody?: Buffer }) {
    const env = getEnv();
    if (!env.STRIPE_WEBHOOK_SECRET) throw new BadRequestException("Webhook de Stripe no configurado");
    const sig = req.headers["stripe-signature"] as string | undefined;
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), "utf-8");
    if (!verifyStripeSignature(raw, sig, env.STRIPE_WEBHOOK_SECRET)) {
      throw new UnauthorizedException("Firma de Stripe inválida");
    }
    const event: any = JSON.parse(raw.toString("utf8"));
    // Idempotencia: Stripe reintenta; no procesar el mismo evento dos veces.
    if (event?.id && (await this.alreadyProcessed("stripe", String(event.id), event.type))) {
      return { received: true, deduped: true };
    }
    const obj = event?.data?.object ?? {};
    if (event?.type === "checkout.session.completed") {
      const meta = obj.metadata ?? {};
      const organizationId = meta.organizationId ?? obj.client_reference_id;
      if (organizationId && meta.planCode) {
        // S-4: el monto pagado debe corresponder al del checkout que emitimos
        // (ambos en unidad menor). Sin expectedAmount (sesiones previas) no se valida.
        if (this.amountMismatch(meta.expectedAmount, obj.amount_total)) {
          await this.reportAmountMismatch(organizationId, meta.planCode, "stripe", meta.expectedAmount, obj.amount_total, obj.id);
          return { received: true, rejected: "amount_mismatch" };
        }
        await this.activateOrCredit(organizationId, meta.planCode, "stripe", obj.subscription ?? obj.id, meta.interval === "yearly" ? "yearly" : "monthly");
      }
    }
    return { received: true };
  }

  /** Webhook de Flow: consulta el estado firmado (getStatus) y activa si está pagado. */
  @Post("webhooks/flow")
  async flowWebhook(@Body() body: any) {
    const token = body?.token;
    const settings = await this.paymentSettings.get();
    if (!token || !settings.flow) {
      throw new BadRequestException("Webhook de Flow inválido o no configurado");
    }
    const params: Record<string, string> = { apiKey: settings.flow.apiKey, token };
    params.s = flowSign(params, settings.flow.secretKey);
    const res = await fetch(`${settings.flow.baseUrl}/payment/getStatus?${new URLSearchParams(params).toString()}`);
    const status: any = await res.json().catch(() => ({}));
    // status.status: 1 pendiente · 2 pagado · 3 rechazado · 4 anulado (Flow puede mandarlo como STRING).
    if (Number(status?.status) === 2) {
      let meta: any = {};
      try {
        meta = (typeof status.optional === "string" ? JSON.parse(status.optional) : status.optional) ?? {};
      } catch {
        meta = {};
      }
      // Una compra sin cuenta ya no manda nada en `optional` (Flow lo mostraba en la página de
      // pago): se la encuentra por la orden. Las órdenes viejas traen el token ahí todavía.
      const compraPrevia = await compraPreviaDelPago(meta, String(status?.commerceOrder ?? ""), (orden) =>
        this.prisma.admin.pendingPurchase.findUnique({ where: { commerceOrder: orden }, select: { token: true, planCode: true, amountClp: true } }),
      );
      // v3 (§6.1) — COMPRA SIN CUENTA. Va ANTES de la rama de tenant porque no tiene
      // `organizationId`: no se acredita nada todavía (no hay a quién), solo se marca la compra
      // como pagada y se le manda el enlace para crear la cuenta. La acreditación ocurre al
      // registrarse, por el MISMO camino que un pago normal — un segundo camino de acreditación
      // es un segundo lugar donde se puede regalar saldo.
      if (compraPrevia) {
        if (this.amountMismatch(compraPrevia.expectedAmount, status?.amount)) {
          await this.reportAmountMismatch(null, compraPrevia.planCode, "flow", compraPrevia.expectedAmount, status?.amount, token);
          // NO se marca pagada: el monto no es el que se iba a vender. Pero tampoco se la deja
          // como un checkout abandonado — `REFUND_REQUESTED` es lo que la pone en la lista de
          // cosas que una persona tiene que mirar, con la plata de alguien en el medio.
          await this.prisma.admin.pendingPurchase
            .updateMany({ where: { token: compraPrevia.token, status: "PENDING" }, data: { status: "REFUND_REQUESTED" } })
            .catch(() => undefined);
          return { received: true, rejected: "amount_mismatch" };
        }
        await this.conSello("flow", token, "flow.precompra", async () => {
          await this.marcarCompraPagada(compraPrevia.token, "flow", token);
        });
        return { received: true };
      }
      if (meta.organizationId && meta.planCode) {
        // S-4: lo pagado (getStatus firmado) debe calzar con el checkout emitido. Va ANTES
        // del sello: un monto que no calza no es un pago procesado, es un pago rechazado.
        if (this.amountMismatch(meta.expectedAmount, status?.amount)) {
          await this.reportAmountMismatch(meta.organizationId, meta.planCode, "flow", meta.expectedAmount, status?.amount, token);
          return { received: true, rejected: "amount_mismatch" };
        }
        // Dedup al confirmarse el pago (Flow reenvía callbacks del mismo token), con el
        // sello que se suelta si la acreditación falla.
        const hecho = await this.conSello("flow", token, "flow.payment", async () => {
          await this.activateOrCredit(meta.organizationId, meta.planCode, "flow", token, meta.interval === "yearly" ? "yearly" : "monthly");
          // CERRAR EL INTENTO DE RECARGA. Nada lo hacía: el motor de suscripciones excluye
          // a propósito los cobros `rec-` (si los viera, al confirmarse una recarga le
          // renovaría el mes gratis al cliente), y acá no se tocaba `payment_attempts`. El
          // intento quedaba `pending` para siempre y "hay una recarga en vuelo" pasaba a
          // ser verdad para siempre: la recarga automática cobraba UNA vez en la vida de
          // cada cliente, sin un solo log. Solo se cierran los `rec-`: pisar un intento de
          // suscripción le robaría al motor la renovación del período.
          const orden = String(status?.commerceOrder ?? "");
          if (orden.startsWith(PREFIJO_ORDEN_RECARGA)) {
            await this.prisma.admin.paymentAttempt
              .updateMany({ where: { commerceOrder: orden, status: "pending" }, data: { status: "succeeded", providerRef: token } })
              .catch(() => undefined);
            // §4 — Y LA TARJETA QUEDA ABSUELTA. Un cobro AUTOMÁTICO que se confirma es la
            // prueba de que esa tarjeta admite cargos recurrentes, así que se levanta
            // cualquier marca de "no apta" puesta antes. Es lo que permite que la detección
            // acuse temprano (2 h de "pendiente" en la pasarela) sin castigar a nadie: un
            // veredicto equivocado se borra con el primer cobro bueno.
            //
            // Solo en la rama `rec-`: pagar con el LINK no prueba nada sobre la tarjeta
            // guardada —el link acepta débito justamente porque el pago es único— y marcarla
            // apta por un pago a mano la dejaría intentando cobros que nunca van a entrar.
            await this.prisma.admin.paymentMethod
              .updateMany({ where: { organizationId: meta.organizationId, provider: "flow", autoChargeable: false }, data: { autoChargeable: true } })
              .catch(() => undefined);
          }
        });
        if (!hecho) return { received: true, deduped: true };
      }
    }
    return { received: true };
  }

  /** S-4: hay conflicto solo si ambos montos existen y difieren en más de 1 unidad. */
  private amountMismatch(expected: unknown, paid: unknown): boolean {
    const e = Number(expected);
    const p = Number(paid);
    if (!Number.isFinite(e) || !Number.isFinite(p)) return false;
    return Math.abs(p - e) > 1;
  }

  /** Deja rastro auditable de un pago con monto distinto al del checkout emitido. */
  private async reportAmountMismatch(
    /** `null` en una compra SIN cuenta: no hay tenant al que colgarle el asiento. */
    organizationId: string | null,
    planCode: string,
    provider: string,
    expected: unknown,
    paid: unknown,
    providerRef?: string,
  ): Promise<void> {
    console.error(`✖ billing: monto pagado no coincide (${provider} ${planCode}): esperado=${expected} pagado=${paid} ref=${providerRef}`);
    // Sin organización no hay `withTenant` posible (una compra previa nace antes del tenant). El
    // log queda, y en ese camino el llamador además marca la compra como REFUND_REQUESTED para
    // que aparezca como algo que una persona tiene que mirar y no como un checkout abandonado.
    if (!organizationId) return;
    await this.prisma
      .withTenant(organizationId, (tx) =>
        tx.auditLog.create({
          data: {
            organizationId,
            actorType: "system",
            actorId: "billing-webhook",
            action: "billing.amount_mismatch",
            entityType: "plan",
            entityId: planCode,
            after: { provider, expected: String(expected), paid: String(paid), providerRef: providerRef ?? null },
          },
        }),
      )
      .catch(() => undefined);
  }

  /** Webhook de Lemon Squeezy (MoR). Firma X-Signature (HMAC del raw body). */
  @Post("webhooks/lemonsqueezy")
  async lemonSqueezyWebhook(@Req() req: Request & { rawBody?: Buffer }) {
    const settings = await this.paymentSettings.get();
    const secret = settings.lemonSqueezy?.webhookSecret;
    if (!secret) throw new BadRequestException("Webhook de Lemon Squeezy no configurado");
    const sig = req.headers["x-signature"] as string | undefined;
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), "utf-8");
    if (!verifyLemonSqueezySignature(raw, sig, secret)) {
      throw new UnauthorizedException("Firma de Lemon Squeezy inválida");
    }
    const event: any = JSON.parse(raw.toString("utf8"));
    const eventName: string | undefined = event?.meta?.event_name;
    const custom = event?.meta?.custom_data ?? {};
    const organizationId = custom.organization_id;
    const planCode = custom.plan_code;
    const attrs = event?.data?.attributes ?? {};
    const dataId = event?.data?.id != null ? String(event.data.id) : "";
    const updatedAt = attrs.updated_at ?? "";
    const isPayment = eventName === "subscription_payment_success";
    // IDEMPOTENCIA POR PAGO (auditoría §9.2): antes se deduplicaba por
    // `evento:suscripción:updated_at`, así que los 2-3 webhooks del MISMO cobro
    // (`subscription_created` + `subscription_updated` + `subscription_payment_success`)
    // pasaban el filtro y acreditaban 2-3 veces: cada uno sumaba un mes desde hoy,
    // recargaba la bolsa y emitía factura. Ahora el pago se identifica por el id del
    // objeto de PAGO (`data.id` de la subscription-invoice), idéntico en cada reintento.
    const dedupeKey = isPayment ? `payment:${dataId}` : `${eventName}:${dataId}:${updatedAt}`;
    if (dataId && (await this.alreadyProcessed("lemonsqueezy", dedupeKey, eventName))) {
      return { received: true, deduped: true };
    }
    // DINERO: SOLO el evento de pago exitoso acredita/renueva.
    if (isPayment && organizationId && planCode) {
      await this.activateOrCredit(organizationId, planCode, "lemonsqueezy", dataId || undefined, custom.billing_interval === "yearly" ? "yearly" : "monthly");
      return { received: true, credited: true };
    }
    // ESTADO: el resto de los eventos NO tocan dinero (ni período ni bolsa ni factura).
    if (
      organizationId &&
      (eventName === "subscription_created" ||
        eventName === "subscription_updated" ||
        eventName === "subscription_cancelled" ||
        eventName === "subscription_expired")
    ) {
      await this.applyLemonSubscriptionState(organizationId, eventName, String(attrs.status ?? ""), dataId);
    }
    return { received: true };
  }

  /**
   * Estado (NO dinero) de la suscripción en Lemon Squeezy. `cancelled`/`expired` marcan
   * `cancelAtPeriodEnd` (el motor del worker suspende al vencer el período ya pagado — no
   * se corta el servicio de un período pagado); el resto solo queda auditado. Aquí jamás
   * se renueva el período ni se recarga la bolsa: eso es exclusivo del evento de pago.
   */
  private async applyLemonSubscriptionState(organizationId: string, eventName: string, status: string, providerRef: string) {
    const cancelling =
      eventName === "subscription_cancelled" || eventName === "subscription_expired" || status === "cancelled" || status === "expired";
    const sub = await this.prisma.admin.subscription.findFirst({ where: { organizationId }, orderBy: { createdAt: "desc" }, select: { id: true } });
    if (cancelling && sub) {
      await this.prisma.admin.subscription.update({ where: { id: sub.id }, data: { cancelAtPeriodEnd: true } });
    }
    await this.prisma.admin.auditLog
      .create({
        data: {
          organizationId,
          actorType: "system",
          actorId: "billing-webhook",
          action: `billing.lemonsqueezy.${eventName}`,
          entityType: "subscription",
          entityId: sub?.id ?? organizationId,
          after: { status, providerRef, cancelAtPeriodEnd: cancelling && !!sub },
        },
      })
      .catch(() => undefined);
  }

  /** Enruta el pago confirmado: `pkg:<code>` acredita un paquete; si no, activa plan. */
  private async activateOrCredit(organizationId: string, planCode: string, provider: string, providerRef?: string, interval: string = "monthly") {
    if (planCode.startsWith("pkg:")) return this.creditPackage(organizationId, planCode.slice(4), provider, providerRef);
    // Setup de Conversia (F5/D5): el cobro único NO activa la suscripción — solo marca
    // "setup pagado" y pasa el lifecycle a "implementing". El ciclo mensual (con créditos)
    // lo activa F10 al marcar ENTREGADO (acción explícita; "setup pagado" es precondición).
    if (planCode.startsWith("setup:")) return this.markSetupPaid(organizationId, planCode.slice(6), provider, providerRef);
    return this.activate(organizationId, planCode, provider, providerRef, interval);
  }

  /** Marca el setup de Conversia como pagado (NO activa suscripción). Idempotente. */
  private async markSetupPaid(organizationId: string, vertical: string, provider: string, providerRef?: string) {
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId } });
    if (!org) return;
    const prev = (org.settings as Record<string, unknown> | null) ?? {};
    const prevConversia = (prev.conversia as Record<string, unknown> | undefined) ?? {};
    const nextSettings = {
      ...prev,
      setupPaid: true,
      conversia: { ...prevConversia, lifecycle: "implementing", setupVertical: vertical || null, setupPaidAt: new Date().toISOString() },
    };
    await this.prisma.admin.organization.update({ where: { id: organizationId }, data: { settings: nextSettings as object } });
    await this.prisma.admin.auditLog.create({
      data: { organizationId, actorType: "system", action: "conversia.setup_paid", entityType: "organization", entityId: organizationId, after: { vertical: vertical || null, provider, providerRef: providerRef ?? null } },
    });
  }

  /**
   * FRONTERA DE MARCAS (auditoría 17-oct-2026): un plan solo es contratable por una org
   * de SU marca. Sin esto, cualquier tenant con el código podía contratar el plan de la
   * otra marca (TuBot → conversia_v2_base y viceversa), cruzando modelo de cobro,
   * débitos y catálogo. Un plan sin marca cuenta como tubot (default del schema).
   */
  private async assertPlanBrand(organizationId: string, plan: { brand?: string | null; code: string }): Promise<void> {
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId }, select: { brand: true } });
    const planBrand = plan.brand ?? "tubot";
    if (planBrand !== brandOf(org).key) throw new BadRequestException("Plan no disponible");
  }

  /** Facturables a medida del tenant (settings.billables): se suman a la base del plan. */
  private readBillables(org: { settings?: unknown } | null): Array<{ concept: string; amount: number }> {
    const b = (org?.settings as Record<string, unknown> | undefined)?.billables;
    if (!Array.isArray(b)) return [];
    return b
      .filter((x): x is { concept: string; amount: number } => !!x && typeof (x as any).concept === "string" && Number((x as any).amount) > 0)
      .map((x) => ({ concept: String(x.concept), amount: Math.round(Number(x.amount)) }));
  }

  /**
   * Acredita un PAQUETE de mensajes a la bolsa (compra prepago adicional) y emite
   * la factura. Idempotencia garantizada por el dedup de webhooks del llamador.
   * Nota: los créditos comprados quedan en el saldo y, como todo saldo, están
   * sujetos al tope de acumulación de 1 mes en la renovación.
   */
  private async creditPackage(organizationId: string, code: string, provider: string, providerRef?: string) {
    const pkg = await this.prisma.admin.messagePackage.findUnique({ where: { code } });
    if (!pkg) {
      // Pagó por un pack que ya no existe en el catálogo. No se puede acreditar nada, pero
      // tampoco se puede quedar la plata sin que nadie lo sepa: alguien tiene que devolverla.
      await raiseException(this.prisma.admin, {
        organizationId,
        type: "pago_de_pack_inexistente",
        severity: "critical",
        title: `Pago recibido de un pack que no existe: ${code}`,
        detail: `Llegó la confirmación de un pago (${provider}, ref ${providerRef ?? "sin ref"}) del pack "${code}", que no está en el catálogo. No se acreditó nada: hay que revisar y devolver.`,
        dedupeKey: `${provider}:${providerRef ?? code}`,
      }).catch(() => undefined);
      return;
    }
    // UN PACK DESACTIVADO SE ACREDITA IGUAL. Antes había un `return` mudo acá, y el pack se
    // relee en el momento de la confirmación: si se desactivaba entre el checkout y el pago
    // —por ejemplo durante el go-live, que apaga los packs de la unidad vieja— el cliente
    // pagaba y no recibía nada, sin factura y sin rastro. El checkout lo emitimos nosotros y
    // el monto ya se validó contra el emitido, así que se cumple y se avisa.
    if (!pkg.active) {
      await raiseException(this.prisma.admin, {
        organizationId,
        type: "pago_de_pack_inactivo",
        severity: "warning",
        title: `Pago de un pack ya desactivado: ${pkg.code}`,
        detail: `El pack se desactivó entre el checkout y el pago. Se acreditó igual (el checkout era nuestro y el monto calza), pero revisá si se desactivó a propósito.`,
        dedupeKey: `${provider}:${providerRef ?? pkg.code}`,
      }).catch(() => undefined);
    }
    // IDEMPOTENCIA POR PAGO (auditoría §9.5): confirmar DOS VECES el mismo pago no puede
    // acreditar dos veces el pack. Los packs de CONVERSACIONES ya lo chequeaban por refId;
    // los de MENSAJES (bolsa de plantillas) no tenían defensa propia. El marcador es
    // atómico (unique provider+eventId de webhook_events) y se escribe ANTES de acreditar.
    if (providerRef && (await this.alreadyProcessed("package", `${provider}:${providerRef}:${pkg.code}`, "package.credit"))) {
      return;
    }
    // V2-2 — packs de CONVERSACIONES (type "conversation") acreditan la bolsa V2 (lotes), no
    // la de plantillas. Idempotente por providerRef (dedup del webhook / commerceOrder).
    // CRE 2: los packs de CRÉDITOS IA acreditan la misma bolsa de lotes (un crédito es un
    // crédito). Sin esto, un pack de créditos caería al camino de abajo —la bolsa de
    // PLANTILLAS— y el cliente pagaría por un saldo que su bot no puede usar.
    // v3 — ¿sigue siendo la recarga de su plan? Si no, SE ACREDITA IGUAL y se levanta una
    // excepción para que alguien lo mire.
    //
    // Es deliberado que no se rechace: el checkout lo emitimos nosotros, con el código y el
    // monto validados en `buy-package`, y el cliente ya pagó. Rechazar acá reintroduce el
    // defecto que el comentario de arriba documenta —pagar y no recibir nada, sin factura y
    // sin rastro— por un caso que además es legítimo: cambiar de plan entre el checkout y la
    // confirmación del pago. Lo que no puede pasar es que nadie se entere.
    if (pkg.type === "credit") {
      const mia = await recargaDelPlan(organizationId);
      const v = esLaRecargaDelCliente({ codigo: pkg.code, montoClp: Number(pkg.priceClp), recarga: mia });
      if (!v.ok) {
        await raiseException(this.prisma.admin, {
          organizationId,
          type: "recarga_de_otro_plan",
          severity: "warning",
          title: `Se pagó una recarga que no es la del plan actual: ${pkg.code}`,
          detail:
            `Motivo: ${v.motivo}. La recarga vigente de esta cuenta es ${mia ? `${mia.code} ($${mia.priceClp.toLocaleString("es-CL")})` : "ninguna (está en la prueba)"}. ` +
            "Se acreditó igual porque el cliente pagó un checkout que emitimos nosotros; revisá si cambió de plan a mitad del pago o si hay que ajustar algo.",
          dedupeKey: `${provider}:${providerRef ?? pkg.code}`,
        }).catch(() => undefined);
      }
    }
    if (isLotPack(pkg.type)) {
      await this.creditConversationPackage(organizationId, pkg, provider, providerRef);
      // M1 — SEÑAL "recarga" hacia Meta, con el valor del pack. Se informa CADA VEZ (no es un
      // hito de una sola vez): el valor de por vida del cliente que ve la campaña es la suma de
      // sus recargas, y sellada por nombre quedaría congelada en la primera.
      //
      // La idempotencia la da la referencia del pago, que es el `commerceOrder`. Si no hubiera
      // ninguna, la señal NO se manda: un `Purchase` sin llave con que deduplicarlo se cuenta
      // dos veces en cuanto la pasarela reenvíe el aviso, y un valor contado doble le enseña a
      // Meta que ese público paga el doble de lo que paga.
      //
      // Solo los packs de CRÉDITOS: los de conversaciones son de la unidad vieja y no se venden.
      if (pkg.type === "credit") {
        await informarHitoCapiApi(this.prisma, this.queues, organizationId, "recarga", {
          valorClp: Number(pkg.priceClp) || null,
          extras: {
            referencia: providerRef ?? null,
            tipo: "recarga",
            eventSourceUrl: `${getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL}/cobros`,
          },
        }).catch(() => undefined);
      }
      return;
    }
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
    const currency = org?.currency ?? "CLP";
    const amount = currency === "CLP" ? pkg.priceClp : Number(pkg.priceUsd);
    // B3 — acreditación ATÓMICA (SET balance = balance + credits) para no perder créditos
    // pagados bajo concurrencia (dos compras / compra + renovación). Si la bolsa no existe, se crea.
    let balance: number;
    try {
      const updated = await this.prisma.admin.messageWallet.update({ where: { organizationId }, data: { balance: { increment: pkg.credits } }, select: { balance: true } });
      balance = updated.balance;
    } catch {
      const created = await this.prisma.admin.messageWallet.create({ data: { organizationId, balance: pkg.credits, includedPerPeriod: 0, carryoverCap: 0 }, select: { balance: true } });
      balance = created.balance;
    }
    await this.prisma.admin.walletLedger.create({
      data: { organizationId, delta: pkg.credits, reason: "package_purchase", balanceAfter: balance, refType: "package", refId: pkg.code },
    });
    const count = await this.prisma.admin.invoice.count();
    await this.prisma.admin.invoice.create({
      data: {
        organizationId,
        number: `CONV-${new Date().getFullYear()}-${String(count + 1).padStart(6, "0")}`,
        status: "PAID",
        currency,
        amountDue: amount,
        lines: [{ concept: `Paquete ${pkg.name} (${pkg.credits.toLocaleString("es-CL")} mensajes)`, amount }],
        paidAt: new Date(),
        provider,
        providerRef: providerRef ?? null,
      },
    });
  }

  /**
   * V2-2 — acredita un pack de CONVERSACIONES a la bolsa V2 (lote que expira a 12 meses),
   * paga primero la gracia pendiente, y emite factura. Idempotente por providerRef (el dedup
   * del webhook ya evita reprocesar; aquí reforzamos con un chequeo del ledger por refId).
   */
  private async creditConversationPackage(organizationId: string, pkg: { code: string; name: string; credits: number; priceClp: number; priceUsd: unknown; type?: string }, provider: string, providerRef?: string) {
    // CRE 2 — la boleta nombra la unidad REAL del pack. Un pack de créditos facturado como
    // "3.000 conversaciones" es un documento equivocado en manos del cliente. Y los precios
    // de créditos son con IVA incluido (§5, opción B), así que la boleta lo dice.
    const esCredito = pkg.type === "credit";
    const unidad = esCredito ? "créditos de IA" : "conversaciones";
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId }, select: { currency: true } });
    const currency = org?.currency ?? "CLP";
    const amount = currency === "CLP" ? pkg.priceClp : Number(pkg.priceUsd);
    // Lo comprado dura 12 meses, y ese 12 vive en `@conversia/agents` junto al del cupo del
    // plan: escrito a mano acá, el día que el dueño cambie una de las dos vigencias la otra
    // se queda con el valor viejo y el cliente ve una fecha en la pantalla y otra en el lote.
    const expiresAt = vencimientoDeLoComprado(new Date());
    await this.prisma.withTenant(organizationId, async (tx) => {
      // Idempotencia por pago (refId): no re-acreditar el mismo providerRef.
      if (providerRef) {
        const dup = await tx.conversationCreditLedger.findFirst({ where: { organizationId, reason: "package_purchase", refId: providerRef }, select: { id: true } });
        if (dup) return;
      }
      // periodStart = época si la wallet no existía: "nunca acreditada" (ver auth.service).
      const wallet = await tx.conversationWallet.upsert({ where: { organizationId }, create: { organizationId, periodStart: new Date(0) }, update: {} });
      let credit = pkg.credits;
      // Pagar gracia pendiente primero (los créditos nuevos cubren el negativo).
      if (wallet.graceUsed > 0) {
        const pay = Math.min(wallet.graceUsed, credit);
        await tx.conversationWallet.update({ where: { organizationId }, data: { graceUsed: wallet.graceUsed - pay } });
        credit -= pay;
      }
      if (credit > 0) {
        await tx.conversationCreditLot.create({ data: { organizationId, source: "purchase", amount: credit, remaining: credit, expiresAt, refType: "package", refId: providerRef ?? pkg.code } });
      }
      const agg = await tx.conversationCreditLot.aggregate({ _sum: { remaining: true }, where: { organizationId, remaining: { gt: 0 }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } });
      const w2 = await tx.conversationWallet.findUnique({ where: { organizationId }, select: { graceUsed: true } });
      const balanceAfter = (agg._sum.remaining ?? 0) - (w2?.graceUsed ?? 0);
      await tx.conversationCreditLedger.create({ data: { organizationId, delta: pkg.credits, reason: "package_purchase", balanceAfter, refType: "package", refId: providerRef ?? pkg.code } });
      const count = await tx.invoice.count();
      await tx.invoice.create({
        data: {
          organizationId,
          number: `CONV-${new Date().getFullYear()}-${String(count + 1).padStart(6, "0")}`,
          status: "PAID",
          currency,
          amountDue: amount,
          lines: [{ concept: `Pack ${pkg.name} (${pkg.credits.toLocaleString("es-CL")} ${unidad})${esCredito ? " · IVA incluido" : ""}`, amount }],
          paidAt: new Date(),
          provider,
          providerRef: providerRef ?? null,
        },
      });
    });
  }

  // ============================ AUTO-RECARGA (V2-2) ============================

  /** Config de auto-recarga del tenant (settings.autoRecharge). OFF por defecto. */
  @Get("auto-recharge")
  async getAutoRecharge() {
    const ctx = requireContext();
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } });
    const ar = (((org?.settings as Record<string, any> | null)?.autoRecharge ?? {}) as Record<string, any>);
    // CRE 2 — los packs que se ofrecen son los de la unidad que cobra SU plan.
    const unit = await packUnitForOrg(ctx.organizationId);
    // v3 — con créditos, la ÚNICA recarga que se ofrece es la del plan del cliente. Las otras
    // dos del catálogo son de otros planes: el servidor las rechaza, así que mostrarlas sería
    // ofrecer algo que no se puede elegir.
    const mia = unit === "credit" ? await recargaDelPlan(ctx.organizationId, "conversia") : null;
    const packs =
      unit === "credit"
        ? mia
          ? [{ code: mia.code, name: mia.name, credits: mia.credits, priceClp: mia.priceClp }]
          : []
        : await this.prisma.admin.messagePackage.findMany({ where: { active: true, brand: "conversia", type: unit }, orderBy: { order: "asc" }, select: { code: true, name: true, credits: true, priceClp: true } });
    // CRE 2 (§6) — con Créditos IA los defaults son otros: dispara bajo 50 créditos y el
    // tope son 10 recargas al mes. El umbral de 20 era "conversaciones". Los valores
    // vienen de `@conversia/agents` para no tenerlos escritos acá Y en el worker.
    const defThreshold = unit === "credit" ? AUTO_RECARGA_DEFAULTS.umbralCreditos : AUTO_RECARGA_DEFAULTS.conversaciones.umbral;
    // v3 — el tope por defecto son DOS recargas del pack que de verdad se va a cobrar, no una
    // cifra fija. Con el catálogo v3 cada plan tiene su recarga a su precio ($34.990 el
    // mensual y el bimestral, $24.990 el trimestral), así que los $249.900 de antes eran
    // nueve recargas para uno y diez para otro: el mismo número en pesos autorizaba una
    // cantidad distinta de cobros según el plan. Se mira el pack configurado y, si no hay, el
    // primero de la lista — el mismo que `packCode` ofrece por defecto, para que el tope y el
    // pack sugeridos no se contradigan.
    // Con créditos es la recarga del plan; en la unidad vieja, la configurada o la primera.
    const packSugerido = mia ?? packs.find((p) => p.code === ar.packCode) ?? packs[0] ?? null;
    const defCap =
      unit === "credit"
        ? topeMensualPorDefecto(Number(packSugerido?.priceClp ?? 0))
        : AUTO_RECARGA_DEFAULTS.conversaciones.topeMensualClp;
    return {
      unit,
      enabled: ar.enabled === true,
      thresholdRemaining: Number.isFinite(ar.thresholdRemaining) ? ar.thresholdRemaining : defThreshold,
      packCode: typeof ar.packCode === "string" ? ar.packCode : (packs[0]?.code ?? null),
      monthlyCapClp: Number.isFinite(ar.monthlyCapClp) ? ar.monthlyCapClp : defCap,
      // Sin consentimiento registrado NO se cobra, aunque `enabled` esté en true: el
      // worker lo exige. La pantalla lo muestra para que se pueda volver a pedir.
      consentAt: typeof ar.consentAt === "string" ? ar.consentAt : null,
      // §1 — con el bono de cada pack (calculado, nunca guardado) para que el cliente elija
      // con el mismo dato que ve en la página de precios. Y el TECHO del tope, para que la
      // pantalla no le ofrezca un número que la API va a rechazar.
      packs: ((bonos) =>
        packs.map((p, i) => ({
          code: p.code,
          name: p.name,
          credits: p.credits,
          priceClp: p.priceClp,
          bonoPct: unit === "credit" ? bonos[i] : 0,
          topeMaximoClp: techoDelTope(p.priceClp),
        })))(bonoDePacks(packs.map((p) => ({ credits: p.credits, priceClp: Number(p.priceClp) })))),
      maxRecargasMes: MAX_RECARGAS_MES,
      /** v3 — con cuántas recargas se activa por defecto (el cliente puede subirlo al techo). */
      recargasPorDefecto: RECARGAS_POR_DEFECTO,
      /**
       * v3 — EL TEXTO DE LA CASILLA, producido por el servidor.
       *
       * La pantalla lo muestra tal cual en vez de redactarlo: lo que vale ante un reclamo es lo
       * que se mostró, y el servidor es quien lo guarda al aceptar. Si la pantalla lo escribiera
       * aparte, lo mostrado y lo guardado podrían decir montos distintos.
       */
      consentTexto:
        unit === "credit" && packSugerido
          ? textoDeConsentimiento({
              recarga: { credits: packSugerido.credits, priceClp: Number(packSugerido.priceClp) },
              topeClp: topeMensualPorDefecto(Number(packSugerido.priceClp)),
              umbralCreditos: AUTO_RECARGA_DEFAULTS.umbralCreditos,
              recargasDelTope: RECARGAS_POR_DEFECTO,
            })
          : null,
      consentTextVersion: VERSION_TEXTO_CONSENTIMIENTO,
      /** El texto que el cliente ACEPTÓ, si ya aceptó (puede ser una versión anterior). */
      consentTextoAceptado: typeof ar.consentText === "string" ? ar.consentText : null,
      /** v3 — otra recarga del catálogo más barata por crédito, para ofrecer el cambio de plan. */
      recargaMasBarata: await (async () => {
        if (unit !== "credit" || !mia) return null;
        const b = await recargaMasBarata("conversia");
        return b && b.recarga.code !== mia.code ? { ...b.recarga, planName: b.planName } : null;
      })(),
    };
  }

  @Put("auto-recharge")
  async setAutoRecharge(@Body() body: unknown) {
    const ctx = requirePermission("billing:write");
    const parsed = z
      .object({
        enabled: z.boolean(),
        thresholdRemaining: z.number().int().min(1).max(10000).optional(),
        packCode: z.string().max(60).optional(),
        monthlyCapClp: z.number().int().min(0).max(100000000).optional(),
        /** CRE 2 (§6): casilla explícita "recargar automáticamente cuando se agoten". */
        consent: z.boolean().optional(),
      })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Config de auto-recarga inválida");
    const d = parsed.data;
    // Si se activa, el tope mensual es OBLIGATORIO (patrón OpenAI/Lovable: sin tope no se activa).
    if (d.enabled && !(typeof d.monthlyCapClp === "number" && d.monthlyCapClp > 0)) {
      throw new BadRequestException("Para activar la auto-recarga debes fijar un tope mensual de gasto.");
    }
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } });
    const prev = (org?.settings as Record<string, unknown> | null) ?? {};
    const prevAr = (prev.autoRecharge as Record<string, any>) ?? {};
    // El pack a validar es el que pide la petición o, si no lo trae, el que ya tenía: antes
    // solo se miraba el de la petición, así que un PUT que solo cambiaba el tope no validaba
    // nada sobre el pack con el que de verdad se va a cobrar.
    const codigoPack = d.packCode ?? (typeof prevAr.packCode === "string" ? prevAr.packCode : null);
    let precioPackClp: number | null = null;
    let nombrePack: string | null = null;
    if (d.enabled && codigoPack) {
      const pkg = await this.prisma.admin.messagePackage.findUnique({ where: { code: codigoPack } });
      // Tiene que acreditar la bolsa de LOTES (un pack de plantillas no mantiene vivo al
      // bot) y ser de la UNIDAD del plan: si no, el arbitraje de precios entre las dos
      // unidades quedaba además automatizado, cobrándose solo cada vez que baja el saldo.
      if (!pkg || !pkg.active || !isLotPack(pkg.type)) {
        throw new BadRequestException("El pack de auto-recarga debe ser un pack de conversaciones o de Créditos IA válido");
      }
      const unidadPack = await packUnitForOrg(ctx.organizationId);
      if (pkg.type !== unidadPack) throw new BadRequestException("Ese paquete no corresponde a tu plan");
      precioPackClp = pkg.priceClp;
      nombrePack = pkg.name;
    }
    // EL TOPE, VALIDADO DEL LADO DEL SERVIDOR (reglas en `tope-recarga.ts`): no puede pasar
    // del techo, y subirlo exige volver a aceptar.
    const problemaTope = revisarTope({
      enabled: d.enabled,
      pedido: d.monthlyCapClp,
      previo: Number(prevAr.monthlyCapClp),
      precioPackClp,
      consintio: d.consent === true,
    });
    if (problemaTope === "sobre_el_techo") {
      const techo = techoDelTope(precioPackClp ?? 0);
      throw new BadRequestException(
        `El tope mensual no puede pasar de $${techo.toLocaleString("es-CL")} (${MAX_RECARGAS_MES} recargas de ${nombrePack ?? "tu pack"}). ` +
          `Si necesitás más que eso, conviene cambiar de plan en vez de recargar.`,
      );
    }
    if (problemaTope === "sube_sin_consentir") {
      throw new BadRequestException("Para subir el tope mensual tenés que aceptar de nuevo que cobremos a tu tarjeta hasta ese monto.");
    }
    // CRE 2 (§6) — CONSENTIMIENTO EXPLÍCITO Y REGISTRADO. Activar la recarga automática es
    // autorizarnos a cobrarle a su tarjeta sin que él vuelva a apretar nada, así que queda
    // la fecha y el usuario. Si ya lo había dado, no se vuelve a pedir; al apagarla se
    // borra, para que volver a encenderla exija aceptar de nuevo.
    const topePrevio = Number(prevAr.monthlyCapClp);
    const subeElTope = typeof d.monthlyCapClp === "number" && Number.isFinite(topePrevio) && d.monthlyCapClp > topePrevio;
    const consentAt = resolveConsent({ enabled: d.enabled, previo: prevAr.consentAt, consent: d.consent, subeElTope });
    if (d.enabled && !consentAt) {
      throw new BadRequestException("Para activar la recarga automática tienes que aceptar que cobremos el pack a tu tarjeta cuando tus créditos se estén agotando.");
    }
    // Los defaults dependen de la UNIDAD, igual que en el GET: 50 créditos / 20
    // conversaciones. Si acá cayeran siempre a los de créditos, a un cliente por
    // conversación le quedaría un umbral de 50 conversaciones, que es otra cosa.
    const unitPut = await packUnitForOrg(ctx.organizationId);
    const nextAr = {
      enabled: d.enabled,
      thresholdRemaining:
        d.thresholdRemaining ?? prevAr.thresholdRemaining ?? (unitPut === "credit" ? AUTO_RECARGA_DEFAULTS.umbralCreditos : AUTO_RECARGA_DEFAULTS.conversaciones.umbral),
      packCode: d.packCode ?? prevAr.packCode ?? null,
      // v3 — mismo criterio que el GET: el default son dos recargas del pack configurado,
      // cuyo precio ya se resolvió más arriba para validar el techo.
      monthlyCapClp:
        d.monthlyCapClp ??
        prevAr.monthlyCapClp ??
        (unitPut === "credit" ? topeMensualPorDefecto(precioPackClp ?? 0) : AUTO_RECARGA_DEFAULTS.conversaciones.topeMensualClp),
      consentAt,
      // Quien aceptó ESTE consentimiento: el que lo dio la primera vez o el que subió el tope.
      ...(consentAt && consentAt !== prevAr.consentAt ? { consentBy: ctx.userId } : prevAr.consentBy ? { consentBy: prevAr.consentBy } : {}),
    };
    await this.prisma.admin.organization.update({ where: { id: ctx.organizationId }, data: { settings: { ...prev, autoRecharge: nextAr } as object } });
    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.auditLog.create({ data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "billing.auto_recharge_config", entityType: "organization", entityId: ctx.organizationId, after: nextAr } }),
    );
    return { ok: true, ...nextAr };
  }

  /** V2-2 — historial de auto-recargas (asientos de compra de la bolsa de conversaciones). */
  @Get("auto-recharge/history")
  async autoRechargeHistory() {
    const ctx = requireContext();
    const rows = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.conversationCreditLedger.findMany({ where: { organizationId: ctx.organizationId, reason: "package_purchase" }, orderBy: { createdAt: "desc" }, take: 50, select: { delta: true, balanceAfter: true, refId: true, createdAt: true } }),
    );
    return { items: rows };
  }

  // ============================ V2-9 — ESTADO / ACTIVACIÓN / GRANDFATHERING ============================

  /** Monto por conversación estimado para el simulador (recarga 100/$21.900 → ~$219/conv). */
  private readonly V2_PER_CONV_CLP = 219;

  /**
   * Estado V2 del tenant para la UI (home + facturación): si está en el modelo por
   * conversación, cuántas conversaciones gratis le quedan, el CTA de activación (precio
   * base + packs) y, si es una org V1, si puede migrar (banner grandfathering). Solo lectura.
   */
  @Get("v2")
  async v2Status() {
    const ctx = requireContext();
    const admin = this.prisma.admin;
    const org = await admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true, settings: true, currency: true } });
    const brand = brandOf(org).key;
    const feats = await this.activePlanFeatures(ctx.organizationId);
    // CRE 2 — las dos unidades (conversación y Créditos IA) comparten esta pantalla: el
    // saldo vive en los mismos lotes y el cliente ve el mismo medidor. Si `isV2` siguiera
    // mirando solo `conversationDebitsWallet`, el día que se activen los créditos el
    // cliente abriría su Inicio y no vería saldo por ninguna parte.
    const unit = await packUnitForOrg(ctx.organizationId);
    const isV2 = feats.conversationDebitsWallet === true || feats.aiCreditsWallet === true;
    const included = unit === "credit" ? Number(feats.aiCreditsIncluded) || 0 : Number(feats.conversationsIncluded) || 0;
    const lifecycle = ((org?.settings as any)?.conversia?.lifecycle as string | undefined) ?? null;
    // M3.2 — el bloque `conversia` de los ajustes, donde vive el sello de inicio de la prueba.
    const conversiaSettings = (((org?.settings as Record<string, unknown> | null) ?? {}).conversia ?? {}) as Record<string, unknown>;
    const base = await admin.plan.findUnique({ where: { code: unit === "credit" ? "conversia_creditos_base" : "conversia_v2_base" } });
    const packs = await admin.messagePackage.findMany({ where: { active: true, brand: "conversia", type: unit }, orderBy: { order: "asc" } });
    const activation = base
      ? {
          basePlanCode: base.code,
          basePriceClp: Number(base.priceClp),
          basePriceUsd: Number(base.priceUsd),
          baseIncluded: Number((base.features as any)?.aiCreditsIncluded ?? (base.features as any)?.conversationsIncluded) || 100,
          packs: packs.map((p) => ({ code: p.code, name: p.name, credits: p.credits, priceClp: p.priceClp, priceUsd: Number(p.priceUsd) })),
        }
      : null;

    // Modelo por conversación: saldo + si está en prueba (lifecycle v2_trial / incluido 0).
    let trial: { active: boolean; freeRemaining: number; freeTotal: number } | null = null;
    let wallet: { remaining: number; graceUsed: number } | null = null;
    if (isV2) {
      const sum = await this.conversationWalletSummary(ctx.organizationId, included, unit === "credit" ? { unit: "credit", graceLimit: 100 } : {});
      wallet = { remaining: sum.remaining, graceUsed: sum.graceUsed };
      const inTrial = lifecycle === "v2_trial" || included === 0;
      if (inTrial) {
        // En prueba el único saldo es el lote de bienvenida. Cuánto fue sale del PLAN de
        // prueba (30 por conversación · 200 en créditos), no de un número escrito acá:
        // si no, al activar créditos la barra diría "200 de 30".
        const trialPlan = await admin.plan.findUnique({
          where: { code: unit === "credit" ? "conversia_creditos_trial" : "conversia_v2_trial" },
          select: { features: true, trialDays: true },
        });
        // M3.1 — SIN RESPALDO ESCRITO A MANO. Antes había un `|| 30`: si el plan de prueba sale
        // sin `signupGiftCredits`, la barra mostraba «200 de 30» —el total equivocado, pasada de
        // largo— y nadie podía saber de dónde venía el 30. Ahora, sin el dato, no se dibuja la
        // barra de prueba: un total equivocado es peor que ninguno, porque el cliente lo cree.
        const regalo = regaloDeBienvenida(trialPlan?.features);
        /**
         * M3.2 — LOS DÍAS QUE LE QUEDAN DE PRUEBA.
         *
         * Hasta acá la prueba solo terminaba al gastar los créditos, así que no había ningún
         * plazo que mostrar y el panel no podía apurar a nadie. Ahora vence por lo que ocurra
         * primero, y el plazo es el dato que hace falta para decidir si vale la pena pagar hoy.
         *
         * La cuenta la hace la MISMA función que usa el worker para vencerla: si una redondeara
         * distinto, el panel diría «te queda 1 día» con el bot ya pausado.
         */
        const diasDePrueba = diasDePruebaRestantes({
          trialStartedAt: typeof conversiaSettings.trialStartedAt === "string" ? conversiaSettings.trialStartedAt : null,
          trialDays: trialPlan?.trialDays ?? null,
          ahora: new Date(),
        });
        trial =
          regalo === null
            ? null
            : {
                active: true,
                freeRemaining: Math.max(0, Math.min(regalo, sum.remaining)),
                freeTotal: regalo,
                ...(diasDePrueba !== null ? { diasRestantes: diasDePrueba, vencida: diasDePrueba === 0 } : {}),
              };
      }
    }

    // Grandfathering: org conversia V1 (plan conversia_* NO V2) → elegible a migrar.
    let grandfather: { eligible: boolean; v1PlanCode: string; v1PlanName: string; targetUnit: UnidadPrepago | null } | null = null;
    if (brand === "conversia" && !isV2) {
      const sub = await admin.subscription.findFirst({ where: { organizationId: ctx.organizationId, status: { in: ["ACTIVE", "TRIALING"] } }, orderBy: { createdAt: "desc" }, select: { planId: true } });
      const plan = sub?.planId ? await admin.plan.findUnique({ where: { id: sub.planId }, select: { code: true, name: true, features: true } }) : null;
      const migrationScheduled = (org?.settings as any)?.conversia?.v2MigrationScheduled ?? null;
      if (plan && plan.code.startsWith("conversia_") && (plan.features as any)?.conversationDebitsWallet !== true) {
        // CRE 2 — `targetUnit` es la unidad del plan al que lo llevaría el botón, que NO es
        // la de su plan actual: una org V1 no cobra por conversación ni por créditos. El
        // banner titula con esto, porque antes decía "paga solo por conversación" fijo y el
        // día del go-live ofrecía un modelo que ya no se vendía. Sin plan en venta queda
        // `null` y la UI no ofrece nada.
        const enVenta = await planDePrepagoEnVenta(admin as never);
        grandfather = { eligible: !migrationScheduled && enVenta !== null, v1PlanCode: plan.code, v1PlanName: plan.name, targetUnit: enVenta?.unit ?? null };
      }
    }

    return { isV2, unit, lifecycle, trial, wallet, activation, grandfather };
  }

  /**
   * Simulador personal del grandfathering: con el uso REAL de los ~2 últimos meses
   * (usage_events), estima cuánto pagaría el tenant V1 en el modelo por conversación vs.
   * su plan actual. Honesto: es una ESTIMACIÓN (proxy de conversaciones por actividad).
   */
  @Get("v2-simulator")
  async v2Simulator() {
    const ctx = requireContext();
    const admin = this.prisma.admin;
    const org = await admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { currency: true } });
    const currency = org?.currency ?? "CLP";
    const now = new Date();
    const since = new Date(now.getTime() - 60 * 86_400_000);
    // Proxy de conversaciones atendidas: mensajes de WhatsApp (verdad de Meta) / ~6 por
    // conversación. Si la org registra "conversation" directamente, se usa ese.
    const [convAgg, msgAgg] = await Promise.all([
      admin.usageEvent.aggregate({ _sum: { quantity: true }, where: { organizationId: ctx.organizationId, type: "conversation", occurredAt: { gte: since } } }),
      admin.usageEvent.aggregate({ _sum: { quantity: true }, where: { organizationId: ctx.organizationId, type: "whatsapp_message", occurredAt: { gte: since } } }),
    ]);
    const convDirect = Number(convAgg._sum.quantity ?? 0);
    const msgs = Number(msgAgg._sum.quantity ?? 0);
    const totalConvs = convDirect > 0 ? convDirect : Math.round(msgs / 6);
    const monthlyConvs = Math.round(totalConvs / 2); // ~2 meses de ventana

    // CRE 2 — se cotiza EL MISMO plan al que lleva el botón "Cambiarme" (`v2-migrate`), por
    // `planDePrepagoEnVenta`. Antes esto leía `conversia_v2_base` escrito a mano: el día del
    // go-live el cliente V1 veía "$18.900 + $219 por conversación extra" al lado de un botón
    // que lo dejaba en "$24.990 con 300 créditos". Sin plan activo no se inventa un precio.
    const enVenta = await planDePrepagoEnVenta(admin as never);
    const unit: UnidadPrepago | null = enVenta?.unit ?? null;
    const base = enVenta?.plan ?? null;
    const included = base && unit ? incluidoDelPlan(base, unit) : 0;
    const basePrice = base ? (currency === "CLP" ? Number(base.priceClp) : Number(base.priceUsd)) : 0;

    // En créditos el extra NO se vende de a uno: se compra la recarga básica entera, así que
    // el estimado honesto son recargas completas (el cálculo con el que se calibró el precio:
    // plan + 7 recargas ≈ $200.000 al mes). El precio por crédito sale del catálogo, nunca
    // escrito acá.
    let recarga: { code: string; credits: number; priceClp: number; priceUsd: number } | null = null;
    let necesita = monthlyConvs; // en la unidad del plan
    let extra = 0;
    let recargas = 0;
    let estimated = 0;
    if (unit === "credit") {
      // El cuántos-créditos-por-conversación lo da el MEDIDOR, no un supuesto propio: ya
      // pasó que dos superficies tuvieran el suyo (4,2 contra 9) y el mismo cliente viera
      // "238 conversaciones" en una pantalla y "111" en la otra, en la misma sesión.
      const medidor = await this.creditMeter(ctx.organizationId, 0).catch(() => null);
      const porConv = Number(medidor?.creditosPorConversacion) || CREDITOS_POR_CONVERSACION_POR_DEFECTO;
      necesita = Math.ceil(monthlyConvs * porConv);
      extra = Math.max(0, necesita - included);
      const pack = await admin.messagePackage.findFirst({
        where: { active: true, brand: "conversia", type: "credit" },
        orderBy: { order: "asc" },
      });
      recarga = pack ? { code: pack.code, credits: pack.credits, priceClp: Number(pack.priceClp), priceUsd: Number(pack.priceUsd) } : null;
      recargas = recarga && recarga.credits > 0 ? Math.ceil(extra / recarga.credits) : 0;
      const precioRecarga = recarga ? (currency === "CLP" ? recarga.priceClp : recarga.priceUsd) : 0;
      estimated = Math.round(basePrice + recargas * precioRecarga);
    } else {
      extra = Math.max(0, monthlyConvs - included);
      const perConv = currency === "CLP" ? this.V2_PER_CONV_CLP : 0.23;
      estimated = Math.round(basePrice + extra * perConv);
    }
    const v2Estimated = estimated;

    // Precio actual del tenant (plan V1 vigente).
    const sub = await admin.subscription.findFirst({ where: { organizationId: ctx.organizationId, status: { in: ["ACTIVE", "TRIALING"] } }, orderBy: { createdAt: "desc" }, select: { planId: true, lockedPriceClp: true, lockedPriceUsd: true } });
    const plan = sub?.planId ? await admin.plan.findUnique({ where: { id: sub.planId }, select: { name: true, priceClp: true, priceUsd: true } }) : null;
    const v1Current = currency === "CLP" ? Number(sub?.lockedPriceClp ?? plan?.priceClp ?? 0) : Number(sub?.lockedPriceUsd ?? plan?.priceUsd ?? 0);

    return {
      currency,
      windowDays: 60,
      monthlyConversations: monthlyConvs,
      estimateBasis: convDirect > 0 ? "conversation_events" : "whatsapp_messages_proxy",
      v1: { planName: plan?.name ?? "actual", monthlyPrice: v1Current },
      // `unit` manda sobre los textos de la pantalla: a quien va a pagar con Créditos IA no
      // se le puede titular "paga solo por conversación" ni prometerle "100 conversaciones
      // de cortesía" cuando el plan le va a regalar 1.000 créditos. `null` = el dueño no ha
      // encendido ningún plan de prepago: no hay nada que ofrecer, y la UI lo oculta.
      unit,
      v2: {
        basePlanCode: base?.code ?? null,
        included,
        estimatedMonthly: v2Estimated,
        extraConversations: unit === "credit" ? 0 : extra,
        /** Créditos que haría su uso al mes, y cuántos no cubre el plan. Solo en créditos. */
        creditsNeeded: unit === "credit" ? necesita : null,
        extraCredits: unit === "credit" ? extra : null,
        /** El extra se paga en recargas ENTERAS: así se calibró el precio y así se cobra. */
        recharges: unit === "credit" ? recargas : null,
        rechargePack: recarga,
        /** Cortesía del primer mes, del plan (1.000 créditos o 100 conversaciones). */
        courtesy: base ? cortesiaDelPlan(base) : null,
      },
      savesMoney: base !== null && v1Current > 0 && v2Estimated < v1Current,
    };
  }

  /**
   * Migración 1-click al modelo por conversación (opt-in, sin fecha forzada): cambia el
   * plan a conversia_v2_base (precio sellado), regala 100 conversaciones de cortesía del
   * primer mes (lote 35 días) y marca el lifecycle. NO cobra ahora: el nuevo precio (más
   * barato) se cobra en la próxima renovación. Idempotente (no re-migra si ya está en V2).
   */
  @Post("v2-migrate")
  async v2Migrate() {
    const ctx = requirePermission("billing:write");
    const admin = this.prisma.admin;
    const org = await admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true, settings: true } });
    if (brandOf(org).key !== "conversia") throw new BadRequestException("La migración V2 es solo para cuentas Conversia.");
    const feats = await this.activePlanFeatures(ctx.organizationId);
    if (feats.conversationDebitsWallet === true || feats.aiCreditsWallet === true) return { ok: true, already: true };
    // CRE 2 — migra al plan de prepago que esté ACTIVO: Créditos IA si el dueño ya encendió
    // ese catálogo, y si no el de conversaciones. Sin esto, el día del cambio esta ruta
    // dejaría al cliente en un plan desactivado (sin saldo que acreditar y sin poder pagar).
    // Va por `planDePrepagoEnVenta`, el MISMO lector que usa el simulador: cuando cada uno
    // resolvía el plan por su cuenta, el estimado cotizaba un modelo y el botón contrataba
    // el otro.
    const enVenta = await planDePrepagoEnVenta(admin as never);
    if (!enVenta) throw new BadRequestException("El modelo de prepago aún no está disponible.");
    const base = (await admin.plan.findUnique({ where: { code: enVenta.plan.code } }))!;
    // Cortesía del primer mes, del catálogo: 100 conversaciones o su equivalente en
    // créditos (×10, §8.4). Escrita en el plan para que el día del cambio no quede un "100"
    // en el código regalando diez veces menos de lo que corresponde.
    const cortesia = cortesiaDelPlan(base as never);

    const sub = await admin.subscription.findFirst({ where: { organizationId: ctx.organizationId, status: { in: ["ACTIVE", "TRIALING"] } }, orderBy: { createdAt: "desc" } });
    // Cambia el plan de la suscripción vigente a V2 (precio sellado V2). Mantiene periodEnd
    // → se cobra el nuevo precio en la próxima renovación (más barato; sin cobro sorpresa hoy).
    if (sub) {
      await admin.subscription.update({ where: { id: sub.id }, data: { planId: base.id, lockedPriceClp: base.priceClp, lockedPriceUsd: base.priceUsd } });
    } else {
      const periodEnd = new Date(Date.now() + 30 * 86_400_000);
      await admin.subscription.create({ data: { organizationId: ctx.organizationId, planId: base.id, status: "ACTIVE", interval: "monthly", periodStart: new Date(), periodEnd, lockedPriceClp: base.priceClp, lockedPriceUsd: base.priceUsd } });
    }
    await admin.organization.update({ where: { id: ctx.organizationId }, data: { planId: base.id } });

    // 100 conversaciones de cortesía del primer mes (lote 35 días). Idempotente por refId.
    const refId = `v2_migration:${ctx.organizationId}`;
    await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const dup = await tx.conversationCreditLedger.findFirst({ where: { organizationId: ctx.organizationId, refType: "migration_courtesy", refId }, select: { id: true } });
      if (dup) return;
      const expiresAt = new Date(Date.now() + 35 * 86_400_000);
      await tx.conversationWallet.upsert({ where: { organizationId: ctx.organizationId }, create: { organizationId: ctx.organizationId, periodStart: new Date(0) }, update: {} });
      await tx.conversationCreditLot.create({ data: { organizationId: ctx.organizationId, source: "bonus", amount: cortesia, remaining: cortesia, expiresAt, refType: "migration_courtesy", refId } });
      await tx.conversationCreditLedger.create({ data: { organizationId: ctx.organizationId, delta: cortesia, reason: "admin_adjust", balanceAfter: cortesia, refType: "migration_courtesy", refId } });
    });

    const prev = (org?.settings as Record<string, unknown> | null) ?? {};
    const prevConversia = (prev.conversia as Record<string, unknown> | undefined) ?? {};
    await admin.organization.update({
      where: { id: ctx.organizationId },
      data: { settings: { ...prev, conversia: { ...prevConversia, lifecycle: "v2", v2MigratedAt: new Date().toISOString() } } as object },
    });
    // `cortesia`, no un 100 escrito a mano: el lote que se acredita arriba usa `cortesia`
    // (1.000 en Créditos IA), así que un 100 fijo dejaba la auditoría contando una décima
    // parte de lo que se regaló de verdad, y el mensaje de la pantalla prometiendo eso.
    await admin.auditLog.create({ data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "billing.v2_migrate", entityType: "subscription", entityId: base.id, after: { courtesyCredits: cortesia, planCode: base.code, unit: enVenta.unit } as object } });
    return { ok: true, migrated: true, courtesyCredits: cortesia, planCode: base.code, unit: enVenta.unit };
  }

  /**
   * Activa/renueva la suscripción del tenant y emite la factura pagada. La usan
   * el mock (dev) y los webhooks de Stripe/Flow/Lemon Squeezy (prod). Cliente admin: es una
   * operación de plataforma sobre subscription/organization/invoice.
   */
  private async activate(organizationId: string, planCode: string, provider: string, providerRef?: string, interval: string = "monthly") {
    const plan = await this.prisma.admin.plan.findUnique({ where: { code: planCode } });
    if (!plan) return;
    const org = await this.prisma.admin.organization.findUnique({ where: { id: organizationId } });
    if (!org) return;
    const currency = org.currency ?? "CLP";
    const yearly = interval === "yearly";
    const monthlyAmount = currency === "CLP" ? Number(plan.priceClp) : Number(plan.priceUsd);
    const yearlyAmount = currency === "CLP" ? Number(plan.priceClpYearly ?? 0) : Number(plan.priceUsdYearly ?? 0);
    // Si se pidió anual pero el plan no tiene precio anual, cae a mensual (defensivo).
    const useYearly = yearly && yearlyAmount > 0;
    const baseAmount = useYearly ? yearlyAmount : monthlyAmount;
    // v3 — EL PERÍODO LO MANDA EL PLAN, en días (30/60/90). Antes era «+1 mes» para todo el
    // mundo: al bimestral y al trimestral se les habría cobrado de nuevo a los 30 días de un
    // período que el cliente pagó por 60 o 90, y su `validUntil` habría vencido a los 30.
    // La cadencia anual legada sigue en meses de calendario: ahí «un año» sí quiere decir la
    // misma fecha del año siguiente.
    //
    // `periodStart` se calcula UNA vez y se reutiliza. Antes había tres `new Date()` sueltos
    // (el de `periodEnd` y los dos del upsert de la suscripción), así que el inicio guardado y
    // el que sirvió para calcular el fin no eran exactamente el mismo instante.
    const periodStart = new Date();
    const periodEnd = finDelPeriodo(periodStart, plan, useYearly ? "yearly" : "monthly");

    const existing = await this.prisma.admin.subscription.findFirst({ where: { organizationId }, orderBy: { createdAt: "desc" } });

    // Modelo PREPAGO: plan base + FACTURABLES a medida del tenant (plan "desde").
    // Los mensajes de plantilla se pagan por adelantado con la bolsa + paquetes.
    const billables = this.readBillables(org);
    const lines: Array<{ concept: string; amount: number }> = [
      { concept: `Plan ${plan.name} (${useYearly ? "anual" : "mensual"})`, amount: baseAmount },
      ...billables,
    ];

    // Grandfathering (F5/H12): se SELLA el precio del plan al contratar/cambiar. Si luego
    // sube el "precio de lanzamiento", esta suscripción conserva el precio sellado.
    if (existing) {
      await this.prisma.admin.subscription.update({ where: { id: existing.id }, data: { planId: plan.id, status: "ACTIVE", interval: useYearly ? "yearly" : "monthly", periodStart, periodEnd, lockedPriceClp: plan.priceClp, lockedPriceUsd: plan.priceUsd } });
    } else {
      await this.prisma.admin.subscription.create({ data: { organizationId, planId: plan.id, status: "ACTIVE", interval: useYearly ? "yearly" : "monthly", periodStart, periodEnd, lockedPriceClp: plan.priceClp, lockedPriceUsd: plan.priceUsd } });
    }
    // Al pagar, la VIGENCIA salta al fin del período pagado y la prueba queda
    // "convertida" (el ciclo de trial ya no la toca). Sin esto, un tenant que paga
    // dentro de la prueba conservaría el `validUntil` del día 7 y `assertOrgActive`
    // lo bloquearía por "vigencia vencida" pese a haber pagado.
    const prevSettings = (org.settings as Record<string, unknown> | null) ?? {};
    const prevTrial = (prevSettings.trial as Record<string, unknown> | undefined) ?? {};
    const nextSettings: Record<string, unknown> = { ...prevSettings, validUntil: periodEnd.toISOString(), trial: { ...prevTrial, state: "converted" } };
    // V2-9 — si se activa un plan por conversación (Base), se DESPAUSA la prueba V2: se
    // limpian graceStartedAt/paused/aiMode forzado y el aiKillSwitch que puso la pausa, y
    // el lifecycle pasa a "v2". Así un tenant que estuvo en copiloto/pausa retoma al pagar.
    const planFeats = (plan.features as Record<string, unknown> | null) ?? {};
    if (planFeats.conversationDebitsWallet === true && (Number(planFeats.conversationsIncluded) || 0) > 0) {
      const prevConversia = (prevSettings.conversia as Record<string, unknown> | undefined) ?? {};
      const { graceStartedAt: _g, paused: _p, aiMode: _m, ...restConversia } = prevConversia;
      nextSettings.conversia = { ...restConversia, lifecycle: "v2" };
      const prevAi = (prevSettings.ai as Record<string, unknown> | undefined) ?? {};
      const { aiKillSwitch: _k, ...restAi } = prevAi;
      nextSettings.ai = restAi;
    }
    await this.prisma.admin.organization.update({ where: { id: organizationId }, data: { status: "ACTIVE", planId: plan.id, settings: nextSettings as object } });

    // Bolsa prepagada: el período pagado recarga el cupo del plan, acumulando el
    // saldo no usado hasta 1 mes de bolsa (docs/PREPAID_WALLET_DESIGN.md).
    await this.topUpWallet(organizationId, plan).catch(() => undefined);

    // SEÑAL "plan activado" hacia Meta Ads: `Subscribe` (lo que ocurrió) y `Purchase` (con lo
    // que Meta optimiza por ingreso y no por volumen). Idempotente por organización y APAGADA
    // por bandera: `FUNNEL_CAPI_ENABLED` nace en false. Va DESPUÉS de dejar el plan activo,
    // para no informar una compra que después falló.
    //
    // M1 — la referencia del pago viaja en los extras: es el `event_id` con que Meta une
    // este evento con el que dispare el navegador en la página de retorno. Sin ella, la misma
    // conversión se cuenta dos veces y el costo por adquisición que se ve en el panel es la
    // mitad del real.
    await informarHitoCapiApi(this.prisma, this.queues, organizationId, "plan_activado", {
      valorClp: Number(plan.priceClp) || null,
      extras: {
        referencia: providerRef ?? null,
        tipo: "plan",
        vertical: ((prevSettings.vertical as Record<string, unknown> | undefined)?.key as string | undefined) ?? null,
        eventSourceUrl: `${getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL}/cobros`,
      },
    }).catch(() => undefined);

    // L2 — si la cuenta vino del bot vendedor y este es su PRIMER pago, la venta se cierra: la
    // conversación de origen queda «pagado» y la cuenta guarda el pago en su `acquisition`.
    await this.cerrarVentaAtribuida(organizationId, { referencia: providerRef ?? `plan:${plan.id}`, montoClp: Number(plan.priceClp) || null, pagadoEn: new Date().toISOString() }).catch((e) =>
      console.error(`✖ No se pudo cerrar la venta atribuida de ${organizationId}:`, (e as Error).message?.slice(0, 160)),
    );

    const totalDue = lines.reduce((a, l) => a + l.amount, 0);
    if (totalDue > 0) {
      const count = await this.prisma.admin.invoice.count();
      await this.prisma.admin.invoice.create({
        data: {
          organizationId,
          number: `CONV-${new Date().getFullYear()}-${String(count + 1).padStart(6, "0")}`,
          status: "PAID",
          currency,
          amountDue: totalDue,
          lines,
          paidAt: new Date(),
          provider,
          providerRef: providerRef ?? null,
        },
      });
    }
  }

  /**
   * Recarga la bolsa al renovar: balance = min(saldo, cupo) + cupo (carryover 1 mes).
   * La regla no cambió; la cuenta ahora la hace `refillMessageWallet` (@conversia/database)
   * en UN solo UPDATE atómico, compartida con el worker y con el Super Admin (§9.3/§9.5).
   */
  private async topUpWallet(organizationId: string, plan: { features: unknown }): Promise<void> {
    const included = messageWalletQuota(plan.features, getEnv().WALLET_DEFAULT_QUOTA);
    await refillMessageWallet(this.prisma.admin, { organizationId, included });
  }
}
