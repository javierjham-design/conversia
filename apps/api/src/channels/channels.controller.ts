import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { z } from "zod";
import { getEnv, withAppSecretProof } from "@conversia/config";
import { TEMPLATE_FIELD_IDS } from "@conversia/types";
import { raiseException } from "@conversia/database";
import { PrismaService } from "../prisma.service";
import { decryptSecret, encryptSecret, maskSecret } from "../common/crypto";
import { desuscribirPagina, planDeDesconexion } from "./desconectar-red";
import { enforcePlanLimit, getTemplatesEntitlement } from "../common/plan-limits";
import { requirePermission } from "../tenancy/permissions";
import { requireContext } from "../tenancy/context";
import { assignPublishedAgentToChannelsSafe } from "../agents/assign-agent-to-channels";
import { CANJE_META_FALLIDO, listWabaPhoneNumbers, subscribeAndRegisterWhatsapp, verifyPhoneNumberOwnership } from "./whatsapp-onboard";
import { QueueService } from "../queues";
import { informarHitoCapiApi } from "../common/funnel-capi";
import { ChannelStatusService } from "./channel-status.service";
import { consultarNumero } from "./channel-status";

/**
 * §4.2 — Mensaje único cuando el canal del tenant no tiene token propio.
 *
 * Antes, estos endpoints caían al token GLOBAL de la plataforma
 * (`META_ACCESS_TOKEN`). Eso significa operar la WABA del cliente con credenciales de
 * la plataforma: la acción sale a Meta de todas formas, pero no es del cliente, no queda
 * limitada a lo suyo y además TAPA que su token esté muerto (el panel se ve "sano"
 * hasta que fallan los envíos de verdad). Ahora falla acá, con qué hacer.
 */
const SIN_TOKEN_PROPIO =
  "Este canal no tiene su propio token de WhatsApp cargado. Reautoriza WhatsApp en Canales (o pega el access token en Editar): la plataforma ya no opera tu WABA con sus credenciales.";

/**
 * §4.3 — Un id de Meta (WABA, número, negocio) es SIEMPRE numérico. Validarlo antes de
 * interpolarlo en una URL de Graph evita que un valor cualquiera —una ruta, un query
 * string, un id de otra cuenta— llegue a construir la llamada. Va junto con
 * `encodeURIComponent` en el punto de uso: cinturón y tirantes.
 */
export const META_ID_RE = /^\d{5,20}$/;

export function assertMetaId(valor: string | null | undefined, nombre: string): string {
  const v = (valor ?? "").trim();
  if (!META_ID_RE.test(v)) {
    throw new BadRequestException(`${nombre} inválido: Meta usa identificadores numéricos de 5 a 20 dígitos.`);
  }
  return v;
}

const createChannelSchema = z.object({
  type: z.enum(["WHATSAPP_CLOUD", "MOCK"]),
  name: z.string().min(2).max(60),
  defaultAgentId: z.string().nullable().optional(),
  // Solo WHATSAPP_CLOUD:
  phoneNumberId: z.string().min(5).optional(),
  wabaId: z.string().min(3).optional(),
  displayPhone: z.string().optional(),
  accessToken: z.string().min(10).optional(),
});

const updateChannelSchema = z.object({
  name: z.string().min(2).max(60).optional(),
  defaultAgentId: z.string().nullable().optional(),
  status: z.enum(["active", "inactive"]).optional(),
  accessToken: z.string().min(10).optional(),
  // Edición en sitio de los datos de WhatsApp (evita borrar+recrear para cambiar
  // algo o repegar un token que caducó).
  displayPhone: z.string().optional(),
  wabaId: z.string().min(3).optional(),
  phoneNumberId: z.string().min(5).optional(),
});

// Plantillas de mensaje de WhatsApp (HSM) — gestión vía Graph API sobre la WABA
// del canal. Reglas de Meta: nombre snake_case, cuerpo con variables {{1}},{{2}}…
// consecutivas y con valores de ejemplo, pie ≤60, hasta 3 botones de respuesta rápida.
const createTemplateSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(512)
    .regex(/^[a-z0-9_]+$/, "solo minúsculas, números y guion bajo (p. ej. recordatorio_cita)"),
  category: z.enum(["UTILITY", "MARKETING", "AUTHENTICATION"]),
  language: z.string().min(2).max(15).regex(/^[a-z]{2}(_[A-Z]{2})?$/, "código de idioma tipo es, es_MX, en_US"),
  headerText: z.string().trim().max(60).optional(),
  bodyText: z.string().trim().min(1).max(1024),
  footerText: z.string().trim().max(60).optional(),
  bodyExamples: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
  quickReplies: z.array(z.string().trim().min(1).max(25)).max(3).optional(),
  // Campo de la plataforma detrás de cada variable {{n}} (posición i = variable i+1),
  // p. ej. ["contact.firstName","appointment.date"]. Se persiste en el config del
  // canal para resolver los valores reales al enviar la plantilla.
  variableFields: z.array(z.enum(TEMPLATE_FIELD_IDS)).max(10).optional(),
});

/** Variables {{n}} del cuerpo; Meta exige que sean consecutivas desde {{1}}. */
function bodyVariableCount(bodyText: string): number {
  const nums = [...bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1]));
  if (nums.length === 0) return 0;
  const max = Math.max(...nums);
  for (let i = 1; i <= max; i++) {
    if (!nums.includes(i)) throw new BadRequestException(`Las variables del cuerpo deben ser consecutivas: falta {{${i}}}`);
  }
  return max;
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw new BadRequestException(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  return r.data;
}

@Controller("channels")
export class ChannelsController {
  constructor(
    private prisma: PrismaService,
    private estado: ChannelStatusService,
    private queues: QueueService,
  ) {}

  /**
   * M1 — SEÑAL "WhatsApp conectado" hacia Meta Ads.
   *
   * Es el hito que separa «probó el generador» de «lo está usando con su número», y el que la
   * campaña necesita para optimizar hacia gente que de verdad se instala.
   *
   * Se llama desde **todos** los caminos que dejan un WhatsApp funcionando (el canal creado a
   * mano, el registro insertado, la coexistencia y el PATCH que repega el número), y es
   * idempotente por organización: el hito se sella una vez y las llamadas de más no hacen nada.
   * Llamarlo de más es gratis; olvidarlo en un camino pierde la señal en silencio, así que hay
   * una prueba que exige que cada manejador que conecta un número lo llame.
   */
  private async avisarWhatsappConectado(organizationId: string): Promise<void> {
    await informarHitoCapiApi(this.prisma, this.queues, organizationId, "whatsapp_conectado", {
      extras: { eventSourceUrl: `${getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL}/canales` },
    }).catch(() => undefined);
  }

  /**
   * A1 — REPORTE DE CONEXIÓN del canal: número, nombre verificado, calidad, modo, quién
   * atiende, si Meta nos avisa de los mensajes y la última actividad, con una lista de
   * chequeos accionables.
   *
   * `?fresh=1` salta la caché de 60 s: lo usa el botón "Probar ahora", que tiene que leer el
   * estado de este segundo y no el de hace un minuto.
   */
  @Get(":id/status")
  async status(@Param("id") id: string, @Query("fresh") fresh?: string) {
    const ctx = requireContext();
    const sinCache = parse(z.object({ fresh: z.enum(["0", "1"]).optional() }), { fresh }).fresh === "1";
    if (sinCache) await this.estado.invalidar(ctx.organizationId, id);
    return this.estado.reporte(ctx.organizationId, id, { sinCache });
  }

  /** Datos para configurar el webhook en Meta (por tenant es el mismo endpoint). */
  @Get("meta/webhook-info")
  webhookInfo() {
    requireContext();
    const env = getEnv();
    return {
      webhookUrl: `${env.API_URL}/webhooks/whatsapp`,
      verifyToken: env.META_VERIFY_TOKEN,
      graphVersion: env.META_GRAPH_VERSION,
      fields: ["messages"],
    };
  }

  @Get()
  list() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const [channels, numbers, accounts, agents, org, crm] = await Promise.all([
        tx.channelConnection.findMany({ orderBy: { createdAt: "asc" } }),
        tx.whatsappPhoneNumber.findMany(),
        tx.whatsappAccount.findMany({ select: { id: true, wabaId: true } }),
        tx.agent.findMany({ where: { deletedAt: null }, select: { id: true, name: true } }),
        tx.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } }),
        tx.metaCrmConnection.findUnique({ where: { organizationId: ctx.organizationId }, select: { status: true } }),
      ]);
      const crmConectado = crm?.status === "CONNECTED";
      const agentName = new Map(agents.map((a) => [a.id, a.name]));
      const wabaByAccount = new Map(accounts.map((a) => [a.id, a.wabaId]));
      const defaultReminderChannelId = ((org?.settings as any)?.messaging?.defaultReminderChannelId as string | undefined) ?? null;
      return channels.map((c) => {
        const number = numbers.find((n) => n.channelConnectionId === c.id);
        return {
          id: c.id,
          type: c.type,
          name: c.name,
          status: c.status,
          // Salud del TOKEN: el estado "error" lo fija markChannelAuthError ante un 190 de Meta
          // (token vencido/revocado). `tokenHealthy=false` → el panel muestra "conexión
          // interrumpida, el equipo ya fue avisado". (Las fallas de config NO cambian el estado.)
          // Instagram y Messenger usan el token de la conexión de Meta CRM: si esa conexión no está
          // CONNECTED (token vencido o revocado, que marca el worker), el canal tampoco está sano.
          tokenHealthy: c.status !== "error" && (!(c.type === "INSTAGRAM" || c.type === "MESSENGER") || crmConectado),
          // Foto de perfil de la página/cuenta IG (pages_read_engagement) —
          // guardada en config al conectar la página en Meta CRM.
          pictureUrl: (((c.config as Record<string, unknown>) ?? {}).pictureUrl as string | undefined) ?? null,
          defaultAgentId: c.defaultAgentId,
          defaultAgentName: c.defaultAgentId ? (agentName.get(c.defaultAgentId) ?? null) : null,
          // Número por defecto para envíos proactivos (recordatorios/plantillas a
          // contactos SIN conversación previa). Configurable por el tenant.
          defaultProactive: c.id === defaultReminderChannelId,
          phoneNumberId: number?.phoneNumberId ?? null,
          displayPhone: number?.displayPhone ?? null,
          wabaId: number ? (wabaByAccount.get(number.accountId) ?? null) : null,
          createdAt: c.createdAt,
        };
      });
    });
  }

  /**
   * Fija el número por defecto para envíos PROACTIVOS (recordatorios/plantillas a
   * contactos sin conversación previa). Regla del envío: si el contacto tiene
   * historial, sale por el mismo número con el que ya habló; si no, por este
   * canal por defecto (o el primero activo si no se configuró). Sin migración
   * (vive en org.settings.messaging.defaultReminderChannelId).
   */
  @Patch("default-proactive")
  async setDefaultProactive(@Body() body: unknown) {
    const ctx = requirePermission("channels:write");
    const parsed = z.object({ channelId: z.string().nullable() }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("channelId requerido (o null para limpiar)");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const org = await tx.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } });
      const settings = (org?.settings ?? {}) as Record<string, any>;
      const messaging = { ...(settings.messaging ?? {}) };
      if (parsed.data.channelId === null) {
        delete messaging.defaultReminderChannelId;
      } else {
        const ch = await tx.channelConnection.findFirst({ where: { id: parsed.data.channelId, status: "active" } });
        if (!ch) throw new BadRequestException("Canal no encontrado o inactivo");
        messaging.defaultReminderChannelId = parsed.data.channelId;
      }
      await tx.organization.update({ where: { id: ctx.organizationId }, data: { settings: { ...settings, messaging } as object } });
      return { ok: true };
    });
  }

  @Post()
  async create(@Body() body: unknown) {
    const ctx = requirePermission("channels:write");
    const input = parse(createChannelSchema, body);

    // WhatsApp Cloud: enganchar el número a Meta ANTES de la transacción (las
    // llamadas de red NO pueden ir dentro de withTenant, que es una tx
    // interactiva). Suscribe la app al WABA (webhooks ENTRANTES) y REGISTRA el
    // número para Cloud API (necesario para ENVIAR; sin esto Meta responde
    // #133010). Antes esto solo lo hacía el Embedded Signup y la conexión manual
    // lo saltaba, dejando el canal a medias. `warnings` avisa si algo falló, sin
    // bloquear la creación del canal.
    let warnings: string[] = [];
    if (input.type === "WHATSAPP_CLOUD") {
      if (!input.phoneNumberId || !input.wabaId || !input.accessToken) {
        throw new BadRequestException("WhatsApp Cloud requiere phoneNumberId, wabaId y accessToken");
      }
      // §4.3/§4.4 — comprobar la propiedad ANTES de suscribir la app y registrar el
      // número: esas dos llamadas ya son cambios en la cuenta de Meta.
      await this.assertChannelOwnership({
        organizationId: ctx.organizationId,
        wabaId: input.wabaId,
        phoneNumberId: input.phoneNumberId,
        accessToken: input.accessToken,
      });
      warnings = (await subscribeAndRegisterWhatsapp(input.wabaId, input.phoneNumberId, input.accessToken)).warnings;
    }

    const created = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      await enforcePlanLimit(
        tx,
        "channels",
        await tx.channelConnection.count({ where: { status: { not: "inactive" } } }),
      );
      if (input.type === "WHATSAPP_CLOUD") {
        const existing = await tx.whatsappPhoneNumber.findUnique({
          where: { phoneNumberId: input.phoneNumberId! },
        });
        if (existing) throw new BadRequestException("Ese phone_number_id ya está conectado");
      }

      const channel = await tx.channelConnection.create({
        data: {
          organizationId: ctx.organizationId,
          type: input.type,
          name: input.name,
          defaultAgentId: input.defaultAgentId ?? null,
          status: "active",
        },
      });

      if (input.type === "WHATSAPP_CLOUD") {
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "whatsapp",
            label: `Token ${input.name}`,
            ciphertext: encryptSecret(input.accessToken!),
          },
        });
        const account = await tx.whatsappAccount.upsert({
          where: { organizationId_wabaId: { organizationId: ctx.organizationId, wabaId: input.wabaId! } },
          update: { credentialId: credential.id },
          create: {
            organizationId: ctx.organizationId,
            wabaId: input.wabaId!,
            name: input.name,
            credentialId: credential.id,
          },
        });
        await tx.whatsappPhoneNumber.create({
          data: {
            organizationId: ctx.organizationId,
            accountId: account.id,
            channelConnectionId: channel.id,
            phoneNumberId: input.phoneNumberId!,
            displayPhone: input.displayPhone ?? input.phoneNumberId!,
            status: "active",
          },
        });
      }

      await tx.auditLog.create({
        data: {
          organizationId: ctx.organizationId,
          actorType: "user",
          actorId: ctx.userId,
          action: "channel.create",
          entityType: "channel_connection",
          entityId: channel.id,
          after: { type: input.type, name: input.name },
        },
      });
      return channel;
    });
    // ETAPA 0 (hallazgo 2) — un canal sin agente por defecto es un número donde NADIE responde.
    // Si la org ya tiene un agente publicado y el canal quedó sin agente, se le asigna solo.
    // Gateado a marca conversia, idempotente y fail-soft (TuBot sale antes de tocar nada).
    await assignPublishedAgentToChannelsSafe(this.prisma, ctx.organizationId, { actorId: ctx.userId });
    if (input.type === "WHATSAPP_CLOUD") await this.avisarWhatsappConectado(ctx.organizationId);
    return { ...created, warnings };
  }

  /** Config pública para el frontend del Embedded Signup (sin secretos). */
  @Get("meta/embedded-config")
  embeddedConfig() {
    requireContext();
    const env = getEnv();
    return {
      appId: env.META_APP_ID,
      configId: env.META_CONFIG_ID,
      graphVersion: env.META_GRAPH_VERSION,
      featureType: env.META_ES_FEATURE_TYPE,
    };
  }

  /**
   * 2.3 — Extras de conexión POR ORG (autenticado; no va en /public/meta-config para no filtrar
   * datos de la org). Devuelve el `preVerifiedPhoneId` del pool ASIGNADO a esta org (para saltar
   * el SMS en el registro insertado), solo si su marca tiene el pool ACTIVO. Apagado → null.
   */
  @Get("connection-extras")
  async connectionExtras() {
    const ctx = requireContext();
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true } });
    const brand = (org?.brand ?? "tubot").toLowerCase();
    const enabled = brand === "conversia" && getEnv().META_PREVERIFIED_ENABLED_CONVERSIA;
    if (!enabled) return { preVerifiedPhoneId: null };
    // Pool global → cliente admin (sin RLS). Devolvemos el número ya asignado a esta org si existe.
    const assigned = await this.prisma.admin.preVerifiedPhone.findFirst({
      where: { organizationId: ctx.organizationId, status: "assigned", brand },
      select: { metaPhoneId: true },
    });
    return { preVerifiedPhoneId: assigned?.metaPhoneId ?? null };
  }

  /**
   * BLOQUE A — el cliente intentó conectar su WhatsApp y falló ≥2 veces. Levanta una
   * excepción en la cola de operación (V2-8) con el detalle técnico para que el equipo
   * lo vea SIN que el cliente tenga que reportar nada. Idempotente por org+día.
   */
  @Post("connect-report")
  async connectReport(@Body() body: unknown) {
    const ctx = requireContext();
    const input = parse(z.object({ detail: z.string().max(2000), attempts: z.number().int().min(1).max(50).optional() }), body);
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { name: true } });
    // PELDAÑO 2 — "número nuevo llave en mano": cuando Meta exige VERIFICACIÓN DEL NEGOCIO
    // (o el número no es elegible para subir de nivel), lo tratamos como una excepción
    // DISTINTA y de mayor toque: operación acompaña al cliente ese mismo día. El resto de
    // fallos siguen como "canal_conexion_fallida".
    const needsVerification = /verif|business verification|not eligible|no elegible|elegib|unverified|no verificad/i.test(input.detail);
    await raiseException(this.prisma.admin, {
      organizationId: ctx.organizationId,
      type: needsVerification ? "verificacion_negocio" : "canal_conexion_fallida",
      title: needsVerification
        ? `Necesita verificación de negocio en Meta — ${org?.name ?? ctx.organizationId}`
        : `No logra conectar su WhatsApp — ${org?.name ?? ctx.organizationId}`,
      severity: "warning",
      detail: `${input.attempts ?? 2} intentos fallidos. Último error: ${input.detail}`.slice(0, 2000),
      dedupeKey: `${ctx.organizationId}:${needsVerification ? "verif" : "conn"}:${new Date().toISOString().slice(0, 10)}`,
    });
    return { ok: true, needsVerification };
  }

  /**
   * Completa el Embedded Signup: intercambia el code por el token del negocio,
   * suscribe nuestra app a su WABA, registra el número y crea el canal.
   */
  @Post("embedded-signup")
  async embeddedSignup(@Body() body: unknown) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    const input = parse(
      z.object({
        code: z.string().min(5),
        wabaId: z.string().min(3),
        phoneNumberId: z.string().min(3),
        businessId: z.string().optional(), // negocio (portfolio) elegido en el ES
        name: z.string().min(2).max(60).optional(),
        defaultAgentId: z.string().nullable().optional(),
        // 2.1 — cómo terminó la sesión del registro insertado (FINISH / coexistencia / …) y en
        // qué pantalla. Lo persistimos en el canal para saber por qué vía se conectó el cliente.
        event: z.string().max(80).optional(),
        currentStep: z.string().max(80).optional(),
      }),
      body,
    );
    if (!env.META_APP_ID || !env.META_APP_SECRET) {
      throw new BadRequestException("Embedded Signup no está configurado en el servidor (META_APP_ID / META_APP_SECRET).");
    }
    const v = env.META_GRAPH_VERSION;

    // 1. code -> token del negocio (long-lived en Embedded Signup)
    const tokenRes = await fetch(
      `https://graph.facebook.com/${v}/oauth/access_token?client_id=${encodeURIComponent(env.META_APP_ID)}&client_secret=${encodeURIComponent(env.META_APP_SECRET)}&code=${encodeURIComponent(input.code)}`,
    );
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    const accessToken: string | undefined = tokenJson?.access_token;
    if (!tokenRes.ok || !accessToken) {
      console.warn(`✖ Canje de código de Meta rechazado (org ${ctx.organizationId}): HTTP ${tokenRes.status} ${JSON.stringify(tokenJson?.error ?? {}).slice(0, 300)}`);
      throw new BadRequestException(CANJE_META_FALLIDO);
    }

    // 2+3. Suscribir la app al WABA (webhooks entrantes) y REGISTRAR el número para Cloud API
    // (necesario para ENVIAR y para sacarlo de "verified_not_registered"). Usa el helper
    // compartido: idempotente (si ya está suscrito/registrado lo trata como éxito), maneja el
    // PIN y el #133005 ("PIN ya configurado") y devuelve avisos claros si algo no quedó.
    const onboard = await subscribeAndRegisterWhatsapp(input.wabaId, input.phoneNumberId, accessToken);

    // 4. Nombre visible del número — best-effort
    let displayPhone = input.phoneNumberId;
    try {
      const numRes = await fetch(
        withAppSecretProof(`https://graph.facebook.com/${v}/${encodeURIComponent(input.phoneNumberId)}?fields=display_phone_number,verified_name`, accessToken),
        { headers: { authorization: `Bearer ${accessToken}` } },
      );
      const numJson: any = await numRes.json();
      if (numRes.ok && numJson?.display_phone_number) displayPhone = numJson.display_phone_number;
    } catch {
      /* ignore */
    }

    // 4b. Nombre del negocio (portfolio) que el usuario eligió en el Embedded
    // Signup — best-effort, solo para mostrarlo/registrarlo (multi-negocio).
    let businessName: string | null = null;
    if (input.businessId) {
      try {
        const bRes = await fetch(
          withAppSecretProof(`https://graph.facebook.com/${v}/${encodeURIComponent(input.businessId)}?fields=name`, accessToken),
          { headers: { authorization: `Bearer ${accessToken}` } },
        );
        const bJson: any = await bRes.json();
        if (bRes.ok && bJson?.name) businessName = bJson.name;
      } catch {
        /* ignore */
      }
    }
    // 4c. Id del usuario/negocio de Meta que autorizó — para mapear el
    // callback de desautorización de la app (deauthorize) a este canal.
    let metaUserId: string | null = null;
    try {
      const meRes = await fetch(withAppSecretProof(`https://graph.facebook.com/${v}/me?fields=id`, accessToken), {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      const meJson: any = await meRes.json();
      if (meRes.ok && meJson?.id) metaUserId = String(meJson.id);
    } catch {
      /* ignore */
    }
    const name = input.name ?? `WhatsApp ${displayPhone}`;
    // 2.1 — cómo se conectó (FINISH estándar vs coexistencia) para guardarlo en el canal.
    const connectEvent = input.event ?? null;

    // §4.3/§4.4 — misma puerta que el alta manual: ids numéricos, ni la WABA ni el número
    // tomados por otra organización (con el cliente admin: bajo RLS la fila del otro
    // tenant no se ve y el choque salía como un 500 feo), y Meta confirmando que el
    // número está en esa WABA. Antes solo se comprobaba la colisión del número; la WABA
    // —que únicamente es única POR organización— no se miraba, así que dos cuentas podían
    // reclamar la misma.
    await this.assertChannelOwnership({
      organizationId: ctx.organizationId,
      wabaId: input.wabaId,
      phoneNumberId: input.phoneNumberId,
      accessToken,
    });

    // 5. Persistir el canal con el token por-WABA cifrado
    const saved = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const existing = await tx.whatsappPhoneNumber.findUnique({ where: { phoneNumberId: input.phoneNumberId } });

      // Re-onboarding idempotente: si ESTE tenant ya tiene el número (bajo RLS solo
      // ve los suyos), refrescamos el token y reactivamos el canal en vez de fallar.
      if (existing) {
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "whatsapp",
            label: `Token Embedded Signup ${name} (reconexión)`,
            ciphertext: encryptSecret(accessToken),
          },
        });
        await tx.whatsappAccount.updateMany({
          where: { organizationId: ctx.organizationId, wabaId: input.wabaId },
          data: { credentialId: credential.id, ...(input.businessId ? { businessId: input.businessId } : {}) },
        });
        if (existing.channelConnectionId) {
          const cc = await tx.channelConnection.findUnique({ where: { id: existing.channelConnectionId }, select: { config: true } });
          await tx.channelConnection.update({
            where: { id: existing.channelConnectionId },
            data: {
              status: "active",
              ...(input.defaultAgentId ? { defaultAgentId: input.defaultAgentId } : {}),
              config: { ...((cc?.config as Record<string, unknown>) ?? {}), ...(metaUserId ? { metaUserId } : {}), ...(connectEvent ? { signupEvent: connectEvent } : {}) },
            },
          });
        }
        await tx.auditLog.create({
          data: {
            organizationId: ctx.organizationId,
            actorType: "user",
            actorId: ctx.userId,
            action: "channel.embedded_signup_reconnect",
            entityType: "channel_connection",
            entityId: existing.channelConnectionId ?? existing.id,
            after: { wabaId: input.wabaId, phoneNumberId: input.phoneNumberId },
          },
        });
        return { ok: true, id: existing.channelConnectionId, name, displayPhone, businessName, reconnected: true, warnings: onboard.warnings };
      }

      await enforcePlanLimit(tx, "channels", await tx.channelConnection.count({ where: { status: { not: "inactive" } } }));
      const channel = await tx.channelConnection.create({
        data: {
          organizationId: ctx.organizationId,
          type: "WHATSAPP_CLOUD",
          name,
          defaultAgentId: input.defaultAgentId ?? null,
          status: "active",
          config: { ...(metaUserId ? { metaUserId } : {}), ...(connectEvent ? { signupEvent: connectEvent } : {}) },
        },
      });
      const credential = await tx.integrationCredential.create({
        data: {
          organizationId: ctx.organizationId,
          provider: "whatsapp",
          label: `Token Embedded Signup ${name}`,
          ciphertext: encryptSecret(accessToken),
        },
      });
      const account = await tx.whatsappAccount.upsert({
        where: { organizationId_wabaId: { organizationId: ctx.organizationId, wabaId: input.wabaId } },
        update: { credentialId: credential.id, ...(input.businessId ? { businessId: input.businessId } : {}) },
        create: { organizationId: ctx.organizationId, wabaId: input.wabaId, businessId: input.businessId ?? null, name, credentialId: credential.id },
      });
      await tx.whatsappPhoneNumber.create({
        data: {
          organizationId: ctx.organizationId,
          accountId: account.id,
          channelConnectionId: channel.id,
          phoneNumberId: input.phoneNumberId,
          displayPhone,
          status: "active",
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId: ctx.organizationId,
          actorType: "user",
          actorId: ctx.userId,
          action: "channel.embedded_signup",
          entityType: "channel_connection",
          entityId: channel.id,
          after: { wabaId: input.wabaId, phoneNumberId: input.phoneNumberId },
        },
      });
      return { ok: true, id: channel.id, name, displayPhone, businessName, warnings: onboard.warnings };
    });
    // ETAPA 0 (hallazgo 2) — camino ESTÁNDAR (Embedded Signup): número conectado y agente
    // publicado, pero el canal se guardaba con `defaultAgentId: null` y nadie respondía.
    // Idempotente: solo rellena los canales sin agente; nunca pisa el que eligió el cliente.
    await assignPublishedAgentToChannelsSafe(this.prisma, ctx.organizationId, { actorId: ctx.userId });
    await this.avisarWhatsappConectado(ctx.organizationId);
    return saved;
  }

  /**
   * PELDAÑO 1 — COEXISTENCIA. Conecta el WhatsApp Business que el cliente YA usa en su
   * teléfono (sin perder la app ni los chats). Flujo gemelo del Embedded Signup pero:
   *  - featureType de onboarding de la app de negocio (lo elige el config_id del popup),
   *  - NO se registra el número (ya está registrado; la conexión por código/QR lo cubre),
   *  - el canal queda marcado `config.coexistence = true`,
   *  - los ecos de lo que el dueño responde A MANO desde su app llegan por el webhook
   *    `smb_message_echoes` y el worker los pinta en la Bandeja (dedupe por wamid).
   * Fail-soft: cualquier fallo levanta una excepción `coexistence_error` en la cola de
   * operación (super admin) y responde 400 con mensaje accionable — nunca un 500.
   */
  @Post("coexistence")
  async coexistence(@Body() body: unknown) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    const input = parse(
      z.object({
        code: z.string().min(5),
        wabaId: z.string().min(3),
        // "Phone Number First" (sep-2026): el evento final de coexistencia trae SOLO waba_id.
        // Por eso phoneNumberId es OPCIONAL: si no llega, se resuelve desde la WABA.
        phoneNumberId: z.string().min(3).optional(),
        businessId: z.string().optional(),
        name: z.string().min(2).max(60).optional(),
        defaultAgentId: z.string().nullable().optional(),
        event: z.string().max(80).optional(),
        currentStep: z.string().max(80).optional(),
      }),
      body,
    );
    if (!env.META_APP_ID || !env.META_APP_SECRET) {
      throw new BadRequestException("La conexión no está configurada en el servidor (META_APP_ID / META_APP_SECRET).");
    }
    const v = env.META_GRAPH_VERSION;
    try {
      // 1. code -> token del negocio.
      const tokenRes = await fetch(
        `https://graph.facebook.com/${v}/oauth/access_token?client_id=${encodeURIComponent(env.META_APP_ID)}&client_secret=${encodeURIComponent(env.META_APP_SECRET)}&code=${encodeURIComponent(input.code)}`,
      );
      const tokenJson: any = await tokenRes.json().catch(() => ({}));
      const accessToken: string | undefined = tokenJson?.access_token;
      if (!tokenRes.ok || !accessToken) {
        console.warn(`✖ Canje de código de Meta rechazado (org ${ctx.organizationId}): HTTP ${tokenRes.status} ${JSON.stringify(tokenJson?.error ?? {}).slice(0, 300)}`);
        throw new BadRequestException(CANJE_META_FALLIDO);
      }

      // §4.3/§4.4 — ANTES de suscribir (suscribir ya es un cambio en la cuenta de Meta):
      // ids numéricos, WABA no tomada por otra organización y, SI el cuerpo trajo un
      // número, que Meta confirme que está en esa WABA. Ese era el agujero: el número del
      // cuerpo se guardaba sin comprobar. Cuando el número NO viene, se resuelve más abajo
      // DESDE la propia WABA, que es verificación por construcción.
      await this.assertChannelOwnership({
        organizationId: ctx.organizationId,
        wabaId: input.wabaId,
        phoneNumberId: input.phoneNumberId ?? null,
        accessToken,
      });

      // 2. Suscribir la app al WABA (webhooks entrantes + ecos). SIN registrar el número
      //    (coexistencia: el número ya está activo en la app del cliente) — la suscripción solo
      //    necesita el waba_id.
      const onboard = await subscribeAndRegisterWhatsapp(input.wabaId, input.phoneNumberId ?? "", accessToken, fetch, { coexistence: true });

      // 2b. Resolver el número desde la WABA (Phone Number First manda solo waba_id). Si el body
      //     trajo phoneNumberId lo usamos; si no, tomamos el primero de la WABA. Puede no existir
      //     aún (lo backfillea el webhook `phone_number`/`smb_app_data`) → canal waba-only.
      let effectivePhoneId: string | null = input.phoneNumberId ?? null;
      let displayPhone: string | null = effectivePhoneId;
      let coexVerified = false;
      if (!effectivePhoneId) {
        const nums = await listWabaPhoneNumbers(input.wabaId, accessToken);
        if (nums[0]) { effectivePhoneId = nums[0].id; displayPhone = nums[0].displayPhone ?? nums[0].id; coexVerified = nums[0].coexVerified; }
      }

      // 3. Nombre visible + señal de coexistencia (si tenemos número y no lo trajimos ya).
      if (effectivePhoneId && !coexVerified) {
        try {
          const numRes = await fetch(
            withAppSecretProof(
              `https://graph.facebook.com/${v}/${encodeURIComponent(effectivePhoneId)}?fields=display_phone_number,verified_name,is_on_biz_app,platform_type`,
              accessToken,
            ),
            { headers: { authorization: `Bearer ${accessToken}` } },
          );
          const numJson: any = await numRes.json();
          if (numRes.ok && numJson?.display_phone_number) displayPhone = numJson.display_phone_number;
          coexVerified = numJson?.is_on_biz_app === true && String(numJson?.platform_type ?? "").toUpperCase() === "CLOUD_API";
        } catch {
          /* ignore */
        }
      }

      // 3b. Nombre del negocio + id del usuario de Meta — best-effort.
      let businessName: string | null = null;
      if (input.businessId) {
        try {
          const bRes = await fetch(
            withAppSecretProof(`https://graph.facebook.com/${v}/${encodeURIComponent(input.businessId)}?fields=name`, accessToken),
            { headers: { authorization: `Bearer ${accessToken}` } },
          );
          const bJson: any = await bRes.json();
          if (bRes.ok && bJson?.name) businessName = bJson.name;
        } catch {
          /* ignore */
        }
      }
      let metaUserId: string | null = null;
      try {
        const meRes = await fetch(withAppSecretProof(`https://graph.facebook.com/${v}/me?fields=id`, accessToken), {
          headers: { authorization: `Bearer ${accessToken}` },
        });
        const meJson: any = await meRes.json();
        if (meRes.ok && meJson?.id) metaUserId = String(meJson.id);
      } catch {
        /* ignore */
      }
      const name = input.name ?? `WhatsApp ${displayPhone ?? "(coexistencia)"}`;
      // `pendingNumber`: canal waba-only (el número aún no está en la WABA); lo backfillea el
      // webhook `phone_number`/`smb_app_data` (ver apps/worker/src/coexistence-sync.ts).
      const config: Record<string, unknown> = { coexistence: true, coexVerified, ...(metaUserId ? { metaUserId } : {}), ...(input.event ? { signupEvent: input.event } : {}), ...(effectivePhoneId ? {} : { pendingNumber: true }) };

      // 4. Persistir el canal coexistente.
      const result = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
        const existing = effectivePhoneId ? await tx.whatsappPhoneNumber.findUnique({ where: { phoneNumberId: effectivePhoneId } }) : null;
        if (existing) {
          const credential = await tx.integrationCredential.create({
            data: {
              organizationId: ctx.organizationId,
              provider: "whatsapp",
              label: `Token coexistencia ${name} (reconexión)`,
              ciphertext: encryptSecret(accessToken),
            },
          });
          await tx.whatsappAccount.updateMany({
            where: { organizationId: ctx.organizationId, wabaId: input.wabaId },
            data: { credentialId: credential.id, ...(input.businessId ? { businessId: input.businessId } : {}) },
          });
          if (existing.channelConnectionId) {
            const cc = await tx.channelConnection.findUnique({ where: { id: existing.channelConnectionId }, select: { config: true } });
            await tx.channelConnection.update({
              where: { id: existing.channelConnectionId },
              data: {
                status: "active",
                ...(input.defaultAgentId ? { defaultAgentId: input.defaultAgentId } : {}),
                config: { ...((cc?.config as Record<string, unknown>) ?? {}), ...config } as object,
              },
            });
          }
          await tx.auditLog.create({
            data: {
              organizationId: ctx.organizationId,
              actorType: "user",
              actorId: ctx.userId,
              action: "channel.coexistence_reconnect",
              entityType: "channel_connection",
              entityId: existing.channelConnectionId ?? existing.id,
              after: { wabaId: input.wabaId, phoneNumberId: effectivePhoneId, coexVerified },
            },
          });
          return { ok: true, id: existing.channelConnectionId, name, displayPhone, businessName, coexistence: true, coexVerified, reconnected: true, warnings: onboard.warnings };
        }

        await enforcePlanLimit(tx, "channels", await tx.channelConnection.count({ where: { status: { not: "inactive" } } }));
        const channel = await tx.channelConnection.create({
          data: {
            organizationId: ctx.organizationId,
            type: "WHATSAPP_CLOUD",
            name,
            defaultAgentId: input.defaultAgentId ?? null,
            status: "active",
            config: config as object,
          },
        });
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "whatsapp",
            label: `Token coexistencia ${name}`,
            ciphertext: encryptSecret(accessToken),
          },
        });
        const account = await tx.whatsappAccount.upsert({
          where: { organizationId_wabaId: { organizationId: ctx.organizationId, wabaId: input.wabaId } },
          update: { credentialId: credential.id, ...(input.businessId ? { businessId: input.businessId } : {}) },
          create: { organizationId: ctx.organizationId, wabaId: input.wabaId, businessId: input.businessId ?? null, name, credentialId: credential.id },
        });
        if (effectivePhoneId) await tx.whatsappPhoneNumber.create({
          data: {
            organizationId: ctx.organizationId,
            accountId: account.id,
            channelConnectionId: channel.id,
            phoneNumberId: effectivePhoneId,
            displayPhone: displayPhone ?? effectivePhoneId,
            status: "active",
          },
        });
        await tx.auditLog.create({
          data: {
            organizationId: ctx.organizationId,
            actorType: "user",
            actorId: ctx.userId,
            action: "channel.coexistence_connect",
            entityType: "channel_connection",
            entityId: channel.id,
            after: { wabaId: input.wabaId, phoneNumberId: effectivePhoneId, coexVerified, pendingNumber: !effectivePhoneId },
          },
        });
        return { ok: true, id: channel.id, name, displayPhone: displayPhone ?? "(se activará en breve)", businessName, coexistence: true, coexVerified, pendingNumber: !effectivePhoneId, warnings: onboard.warnings };
      });
      // ETAPA 0 (hallazgo 2) — mismo cierre que en el camino estándar: el canal coexistente
      // también nacía sin agente por defecto. Fuera de la tx y fail-soft: si falla, el canal
      // queda conectado igual y el cliente puede elegir el agente a mano en Canales.
      await assignPublishedAgentToChannelsSafe(this.prisma, ctx.organizationId, { actorId: ctx.userId });
      await this.avisarWhatsappConectado(ctx.organizationId);
      return result;
    } catch (e) {
      // Fail-soft: deja constancia en la cola de operación y responde accionable (no 500).
      const detail = e instanceof BadRequestException ? e.message : (e as Error).message;
      const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { name: true } }).catch(() => null);
      await raiseException(this.prisma.admin, {
        organizationId: ctx.organizationId,
        type: "coexistence_error",
        title: `No logró conectar por coexistencia — ${org?.name ?? ctx.organizationId}`,
        severity: "warning",
        detail: `Coexistencia QR/código. Error: ${detail}`.slice(0, 2000),
        dedupeKey: `${ctx.organizationId}:coex:${new Date().toISOString().slice(0, 10)}`,
      }).catch(() => undefined);
      if (e instanceof BadRequestException) throw e;
      throw new BadRequestException(`No se pudo conectar tu WhatsApp por coexistencia: ${detail}`);
    }
  }

  @Patch(":id")
  async update(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requirePermission("channels:write");
    const input = parse(updateChannelSchema, body);

    // Estado actual para saber el token/WABA/número EFECTIVOS con los que
    // re-enganchar en Meta si cambian datos de WhatsApp (subscribe+register NO
    // puede ir dentro de withTenant, que es una tx interactiva).
    const current = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const channel = await tx.channelConnection.findUnique({ where: { id } });
      if (!channel) throw new NotFoundException("Canal no encontrado");
      const number = await tx.whatsappPhoneNumber.findFirst({ where: { channelConnectionId: id } });
      const account = number ? await tx.whatsappAccount.findUnique({ where: { id: number.accountId } }) : null;
      const credential = account?.credentialId
        ? await tx.integrationCredential.findUnique({ where: { id: account.credentialId } })
        : null;
      return {
        type: channel.type,
        numberId: number?.id ?? null,
        accountId: account?.id ?? null,
        wabaId: account?.wabaId ?? null,
        phoneNumberId: number?.phoneNumberId ?? null,
        token: credential ? decryptSecret(credential.ciphertext) : null,
      };
    });

    // Re-enganche en Meta si es WhatsApp y se repega el token o cambia WABA/número.
    // Un token fresco RE-REGISTRA el número (justo el caso del token de prueba que
    // caduca cada 24h): así al editar el canal vuelve a poder ENVIAR sin usar Graph.
    let warnings: string[] = [];
    if (current.type === "WHATSAPP_CLOUD") {
      const effToken = input.accessToken ?? current.token;
      const effWaba = input.wabaId ?? current.wabaId;
      const effPhone = input.phoneNumberId ?? current.phoneNumberId;
      const changedWhatsapp = !!(input.accessToken || input.wabaId || input.phoneNumberId);
      // §4.3/§4.4 — si el PATCH cambia la WABA o el número, hay que volver a comprobar la
      // propiedad: era la puerta más fácil de todas (crear un canal legítimo y después
      // apuntarlo por PATCH al número de otro cliente). Solo cuando cambian de verdad: un
      // PATCH que únicamente repega el token no necesita ir a Meta a preguntar.
      const cambiaDestino = !!(
        (input.wabaId && input.wabaId !== current.wabaId) ||
        (input.phoneNumberId && input.phoneNumberId !== current.phoneNumberId)
      );
      if (cambiaDestino && effToken && effWaba) {
        await this.assertChannelOwnership({
          organizationId: ctx.organizationId,
          wabaId: effWaba,
          phoneNumberId: effPhone ?? null,
          accessToken: effToken,
        });
      }
      if (changedWhatsapp && effToken && effWaba && effPhone) {
        warnings = (await subscribeAndRegisterWhatsapp(effWaba, effPhone, effToken)).warnings;
      }
    }

    const updated = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const channel = await tx.channelConnection.findUnique({ where: { id } });
      if (!channel) throw new NotFoundException("Canal no encontrado");

      // Repegar token → nueva credencial cifrada sobre la WABA del canal.
      if (input.accessToken && current.accountId) {
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "whatsapp",
            label: `Token ${input.name ?? channel.name} (editado)`,
            ciphertext: encryptSecret(input.accessToken),
          },
        });
        await tx.whatsappAccount.update({ where: { id: current.accountId }, data: { credentialId: credential.id } });
      }

      // WABA ID (sobre la cuenta).
      if (input.wabaId && current.accountId && input.wabaId !== current.wabaId) {
        await tx.whatsappAccount.update({ where: { id: current.accountId }, data: { wabaId: input.wabaId } });
      }

      // Número visible y/o phone_number_id (sobre el número del canal).
      const changingPhone = !!(input.phoneNumberId && input.phoneNumberId !== current.phoneNumberId);
      if (current.numberId && (input.displayPhone !== undefined || changingPhone)) {
        if (changingPhone) {
          const clash = await tx.whatsappPhoneNumber.findUnique({ where: { phoneNumberId: input.phoneNumberId! } });
          if (clash) throw new BadRequestException("Ese phone_number_id ya está conectado en otro canal");
        }
        await tx.whatsappPhoneNumber.update({
          where: { id: current.numberId },
          data: {
            ...(changingPhone ? { phoneNumberId: input.phoneNumberId! } : {}),
            ...(input.displayPhone !== undefined
              ? { displayPhone: input.displayPhone || input.phoneNumberId || current.phoneNumberId || "" }
              : {}),
          },
        });
      }

      await tx.auditLog.create({
        data: {
          organizationId: ctx.organizationId,
          actorType: "user",
          actorId: ctx.userId,
          action: "channel.update",
          entityType: "channel_connection",
          entityId: id,
          after: {
            ...(input.name ? { name: input.name } : {}),
            ...(input.wabaId ? { wabaId: input.wabaId } : {}),
            ...(input.phoneNumberId ? { phoneNumberId: input.phoneNumberId } : {}),
            tokenRotated: !!input.accessToken,
          },
        },
      });

      return tx.channelConnection.update({
        where: { id },
        data: {
          ...(input.name ? { name: input.name } : {}),
          ...(input.defaultAgentId !== undefined ? { defaultAgentId: input.defaultAgentId } : {}),
          // Repegar token limpia el estado de error (se re-evalúa al probar).
          ...(input.status ? { status: input.status } : input.accessToken ? { status: "active" } : {}),
        },
      });
    });

    if (current.type === "WHATSAPP_CLOUD") await this.avisarWhatsappConectado(ctx.organizationId);
    return { ...updated, warnings };
  }

  /**
   * Reintenta ENGANCHAR el número a Meta: suscribe la app al WABA (entrantes) +
   * registra el número para Cloud API (salientes / lo saca de "Pendiente"). Es lo
   * mismo que corre solo al conectar/editar, pero a demanda y devolviendo el
   * resultado EXACTO por paso — para cuando el registro automático no alcanzó a
   * completarse (p. ej. el número se conectó ANTES de que Meta aprobara el Nombre
   * para mostrar, que es requisito del `register`). Evita tener que usar la Graph
   * API a mano.
   */
  @Post(":id/register")
  async registerNumber(@Param("id") id: string) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    const data = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const channel = await tx.channelConnection.findUnique({ where: { id } });
      if (!channel) throw new NotFoundException("Canal no encontrado");
      if (channel.type !== "WHATSAPP_CLOUD") throw new BadRequestException("Solo aplica a canales de WhatsApp Cloud");
      const number = await tx.whatsappPhoneNumber.findFirst({ where: { channelConnectionId: id } });
      if (!number) throw new BadRequestException("El canal no tiene número asociado");
      const account = await tx.whatsappAccount.findUnique({ where: { id: number.accountId } });
      if (!account?.wabaId) throw new BadRequestException("El canal no tiene una WABA asociada");
      const credential = account.credentialId
        ? await tx.integrationCredential.findUnique({ where: { id: account.credentialId } })
        : null;
      return {
        wabaId: account.wabaId,
        phoneNumberId: number.phoneNumberId,
        // §4.2 — SIN fallback al token global (ver nota en SIN_TOKEN_PROPIO).
        token: credential ? decryptSecret(credential.ciphertext) : null,
      };
    });
    if (!data.token) throw new BadRequestException(SIN_TOKEN_PROPIO);
    const result = await subscribeAndRegisterWhatsapp(data.wabaId, data.phoneNumberId, data.token);
    const ok = result.steps.every((s) => s.ok);
    // Si quedó todo OK y el canal estaba en error, lo reactivamos.
    if (ok) await this.setChannelHealth(ctx.organizationId, id, "active");
    if (ok) await this.avisarWhatsappConectado(ctx.organizationId);
    return { ok, ...result };
  }

  /** Prueba la conexión: para WhatsApp consulta el número en la Graph API de Meta. */
  @Post(":id/test")
  async test(@Param("id") id: string) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    const data = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const channel = await tx.channelConnection.findUnique({ where: { id } });
      if (!channel) throw new NotFoundException("Canal no encontrado");
      if (channel.type === "MOCK") return { mock: true as const };
      // Canales de mensajería de página (sin número): prueba con el token de página.
      if (channel.type === "MESSENGER" || channel.type === "INSTAGRAM") {
        const cfg = (channel.config as Record<string, any>) ?? {};
        return { messaging: true as const, pageId: String(cfg.pageId ?? cfg.igId ?? ""), channelType: channel.type };
      }
      const number = await tx.whatsappPhoneNumber.findFirst({ where: { channelConnectionId: id } });
      if (!number) throw new BadRequestException("El canal no tiene número asociado");
      const account = await tx.whatsappAccount.findUnique({ where: { id: number.accountId } });
      const credential = account?.credentialId
        ? await tx.integrationCredential.findUnique({ where: { id: account.credentialId } })
        : null;
      return {
        mock: false as const,
        phoneNumberId: number.phoneNumberId,
        // §4.2 — SIN fallback al token global (ver nota en SIN_TOKEN_PROPIO).
        token: credential ? decryptSecret(credential.ciphertext) : null,
      };
    });

    if (data.mock) return { ok: true, detail: "Canal mock operativo (no requiere Meta)" };
    if ("messaging" in data && data.messaging) {
      // Deriva el token de página desde la conexión Meta CRM y verifica acceso
      // + suscripción de la app (mismo criterio que el diagnóstico 🩺).
      if (!data.pageId) return { ok: false, detail: "Canal sin pageId en su configuración — re-conecta la página en Integraciones → Meta CRM" };
      try {
        const crm = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
          const conn = await tx.metaCrmConnection.findUnique({ where: { organizationId: ctx.organizationId } });
          if (conn?.status === "CONNECTED" && conn.credentialId) {
            const cred = await tx.integrationCredential.findUnique({ where: { id: conn.credentialId } });
            if (cred) return decryptSecret(cred.ciphertext);
          }
          return null;
        });
        if (!crm) return { ok: false, detail: "Conecta Meta CRM (Integraciones) — este canal usa su token" };
        const { fetchGraphWithProof } = await import("@conversia/config");
        const pageRes = await fetchGraphWithProof(
          `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${encodeURIComponent(data.pageId)}?fields=name,access_token&access_token=${encodeURIComponent(crm)}`,
          crm,
        );
        const pageJson: any = await pageRes.json().catch(() => ({}));
        if (!pageRes.ok || !pageJson.access_token) {
          return { ok: false, detail: `Sin acceso de administración a la página: ${pageJson?.error?.message ?? pageRes.status}` };
        }
        const subsRes = await fetchGraphWithProof(
          `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${encodeURIComponent(data.pageId)}/subscribed_apps?access_token=${encodeURIComponent(pageJson.access_token)}`,
          pageJson.access_token,
        );
        const subsJson: any = await subsRes.json().catch(() => ({}));
        const mine = (subsJson.data ?? []).find((a: any) => String(a.id) === env.META_CRM_APP_ID);
        const fields: string[] = mine?.subscribed_fields ?? [];
        const others = (subsJson.data ?? []).filter((a: any) => String(a.id) !== env.META_CRM_APP_ID).map((a: any) => a.name ?? a.id);
        if (!mine) return { ok: false, detail: `Página «${pageJson.name}» accesible, pero la app NO está suscrita — re-conecta la página en Integraciones → Meta CRM` };
        if (!fields.includes("messages")) {
          return { ok: false, detail: `Suscrita sin el campo messages (${fields.join(", ") || "sin campos"}) — re-conecta la página con la conexión OAuth actual` };
        }
        return {
          ok: true,
          detail: `Página «${pageJson.name}» OK · suscrita con ${fields.join(", ")}${others.length ? ` · ⚠ otras apps suscritas: ${others.join(", ")} (posible receptor principal)` : ""}`,
        };
      } catch (err) {
        return { ok: false, detail: (err as Error).message };
      }
    }
    if (!data.token) return { ok: false, detail: "Sin token: carga el access token del canal" };

    try {
      // §4.2 — la prueba usa SOLO el token del canal. Antes reintentaba con el token
      // global y devolvía "ok ⚠ token vencido", lo que además dejaba la prueba en verde
      // con un token muerto. Ahora un token vencido es un FALLO con el motivo.
      // A1 — la MISMA consulta que usa el reporte de conexión (`channel-status.ts`): un solo
      // lugar que sabe qué campos pedirle a Meta y cómo leer un 190.
      const num = await consultarNumero(data.phoneNumberId, data.token);
      if (!num.ok) {
        if (num.tokenVencido) {
          await this.setChannelHealth(ctx.organizationId, id, "error", "El token del canal está vencido o fue revocado. Reautoriza WhatsApp en Canales.");
          return { ok: false, detail: "El token del canal está vencido o fue revocado — reautoriza WhatsApp en Canales." };
        }
        return { ok: false, detail: num.error ?? "Meta no respondió" };
      }
      const detail = `Número verificado: ${num.displayPhone ?? "?"} (${num.verifiedName ?? "sin nombre"}) · calidad: ${num.qualityRating ?? "?"}`;
      await this.setChannelHealth(ctx.organizationId, id, "active");
      return { ok: true, detail };
    } catch (err) {
      return { ok: false, detail: `Error de red: ${(err as Error).message}` };
    }
  }

  /** Salud del canal: últimos eventos de WhatsApp (auth, calidad, plantillas, cuenta). */
  @Get("health/events")
  healthEvents() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const events = await tx.integrationEvent.findMany({
        where: { provider: "whatsapp" },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, type: true, status: true, message: true, createdAt: true },
      });
      return { events };
    });
  }

  // ------------------- Plantillas de mensaje (WABA) -------------------

  /** WABA + token del canal (token por-canal cifrado; fallback al global). */
  private async resolveWaba(
    organizationId: string,
    channelId: string,
  ): Promise<{ wabaId: string; token: string; accountId: string; mappings: Record<string, { fields?: string[] }> }> {
    const env = getEnv();
    const data = await this.prisma.withTenant(organizationId, async (tx) => {
      const channel = await tx.channelConnection.findUnique({ where: { id: channelId } });
      if (!channel) throw new NotFoundException("Canal no encontrado");
      if (channel.type !== "WHATSAPP_CLOUD") {
        throw new BadRequestException("Las plantillas solo aplican a canales de WhatsApp Cloud");
      }
      const number = await tx.whatsappPhoneNumber.findFirst({ where: { channelConnectionId: channelId } });
      const account = number ? await tx.whatsappAccount.findUnique({ where: { id: number.accountId } }) : null;
      if (!account?.wabaId) throw new BadRequestException("El canal no tiene una WABA asociada");
      const credential = account.credentialId
        ? await tx.integrationCredential.findUnique({ where: { id: account.credentialId } })
        : null;
      return {
        wabaId: account.wabaId,
        accountId: account.id,
        // §4.2 — SIN fallback al token global (ver nota en SIN_TOKEN_PROPIO).
        token: credential ? decryptSecret(credential.ciphertext) : null,
        mappings: (((channel.config as any)?.templateMappings ?? {}) as Record<string, { fields?: string[] }>),
      };
    });
    if (!data.token) throw new BadRequestException(SIN_TOKEN_PROPIO);
    return { wabaId: data.wabaId, token: data.token, accountId: data.accountId, mappings: data.mappings };
  }

  /** Proyecta la lista de plantillas de Graph hacia whatsapp_templates (sync). */
  private async persistTemplates(
    organizationId: string,
    accountId: string,
    templates: any[],
    mappings: Record<string, { fields?: string[] }>,
  ): Promise<number> {
    let synced = 0;
    await this.prisma.withTenant(organizationId, async (tx) => {
      const seen = new Set<string>();
      for (const t of templates) {
        const language = String(t.language ?? "es");
        seen.add(`${t.name}::${language}`);
        const body = {
          components: t.components ?? [],
          rejectedReason: t.rejected_reason ?? null,
          variableFields: mappings[t.name]?.fields ?? null,
          syncedAt: new Date().toISOString(),
        } as object;
        await tx.whatsappTemplate.upsert({
          where: {
            organizationId_accountId_name_language: { organizationId, accountId, name: String(t.name), language },
          },
          update: { status: String(t.status ?? "PENDING"), category: String(t.category ?? "UTILITY"), body },
          create: {
            organizationId,
            accountId,
            name: String(t.name),
            language,
            category: String(t.category ?? "UTILITY"),
            status: String(t.status ?? "PENDING"),
            body,
          },
        });
        synced++;
      }
      const existing = await tx.whatsappTemplate.findMany({ where: { accountId }, select: { id: true, name: true, language: true } });
      const stale = existing.filter((e) => !seen.has(`${e.name}::${e.language}`));
      if (stale.length) await tx.whatsappTemplate.deleteMany({ where: { organizationId, id: { in: stale.map((s) => s.id) } } });
    });
    return synced;
  }

  /**
   * Llama a la Graph API con el token del canal; si Meta responde token
   * inválido/vencido (código 190) reintenta con el token global de la
   * plataforma. Cubre canales creados con tokens temporales que expiraron
   * (el permanente vive en el env y es el que usa el worker para enviar).
   */
  /**
   * §4.3 + §4.4 — PUERTA ÚNICA para declarar un par (WABA, número) en una organización.
   *
   * La usan los cuatro caminos por los que entra un número: alta manual, Embedded
   * Signup, coexistencia y el PATCH que cambia la WABA o el número. Antes cada uno
   * guardaba lo que venía en el cuerpo (o en el evento de Meta) sin comprobar nada, así
   * que una organización podía declarar el número de otra y quedar recibiendo y enviando
   * como ella. Hace tres cosas, en este orden:
   *
   *  1. Los ids son numéricos (así no se cuela una ruta ni un query string en una URL de Graph).
   *  2. Ni la WABA ni el número están tomados por OTRA organización. Esta consulta va con
   *     el cliente ADMIN a propósito: bajo RLS no se ve la fila del otro tenant, y entonces
   *     el choque aparecía como un error crudo de base (o, con `wabaId` —que solo es único
   *     POR organización—, no aparecía en absoluto).
   *  3. Meta confirma que el número está en esa WABA, preguntando con el token DEL CLIENTE:
   *     la pregunta es si ÉL tiene acceso. Falla CERRADO.
   */
  private async assertChannelOwnership(opts: {
    organizationId: string;
    wabaId: string;
    phoneNumberId: string | null;
    accessToken: string;
  }): Promise<void> {
    const wabaId = assertMetaId(opts.wabaId, "El id de la WABA");
    const phoneNumberId = opts.phoneNumberId ? assertMetaId(opts.phoneNumberId, "El id del número") : null;

    const admin = this.prisma.admin;
    const wabaAjena = await admin.whatsappAccount.findFirst({
      where: { wabaId, organizationId: { not: opts.organizationId } },
      select: { id: true },
    });
    if (wabaAjena) {
      throw new BadRequestException(
        "Esa cuenta de WhatsApp (WABA) ya está conectada en otra cuenta de la plataforma. Si es tuya, escríbenos por Soporte para moverla.",
      );
    }
    if (phoneNumberId) {
      const numeroAjeno = await admin.whatsappPhoneNumber.findFirst({
        where: { phoneNumberId, organizationId: { not: opts.organizationId } },
        select: { id: true },
      });
      if (numeroAjeno) {
        throw new BadRequestException(
          "Ese número de WhatsApp ya está conectado en otra cuenta de la plataforma. Si es tuyo, escríbenos por Soporte para moverlo.",
        );
      }
      const r = await verifyPhoneNumberOwnership(wabaId, phoneNumberId, opts.accessToken);
      if (r.estado === "ajeno") {
        throw new BadRequestException(
          `Meta dice que ese número no pertenece a la cuenta de WhatsApp indicada (${r.detalle}). Revisa el número y la WABA en tu Administrador de Business de Meta.`,
        );
      }
      if (r.estado === "sin_verificar") {
        throw new BadRequestException(
          `No pudimos confirmar con Meta que el número sea tuyo (${r.detalle}). No conectamos un número sin comprobarlo: revisa el token y vuelve a intentar.`,
        );
      }
    }
  }

  private async graphFetch(url: string, token: string, init?: RequestInit): Promise<{ res: Response; json: any; tokenVencido: boolean }> {
    // appsecret_proof va firmado con el token efectivo.
    const res = await fetch(withAppSecretProof(url, token), {
      ...init,
      headers: { ...((init?.headers as Record<string, string>) ?? {}), authorization: `Bearer ${token}` },
    });
    const json: any = await res.json().catch(() => ({}));
    // §4.2 — antes, si el token del canal devolvía 190, se REINTENTABA la MISMA operación
    // con el token global de la plataforma. Eso hacía la llamada a Graph sobre la WABA del
    // cliente con credenciales de la plataforma: una operación cross-tenant disfrazada de
    // "reintento". El diagnóstico que daba (saber que el token del canal está muerto) se
    // conserva sin hacer la llamada: el 190 YA lo dice.
    const tokenVencido = !res.ok && (json?.error?.code === 190 || res.status === 401);
    return { res, json, tokenVencido };
  }

  /** Actualiza el estado del canal + registra el evento en la actividad (best-effort). */
  private async setChannelHealth(organizationId: string, channelId: string, status: "active" | "error", message?: string) {
    try {
      await this.prisma.withTenant(organizationId, async (tx) => {
        const channel = await tx.channelConnection.findUnique({ where: { id: channelId }, select: { status: true } });
        // No revivir canales desactivados a mano ni repetir el mismo estado.
        if (!channel || channel.status === "inactive" || channel.status === status) return;
        await tx.channelConnection.update({ where: { id: channelId }, data: { status } });
        await tx.integrationEvent.create({
          data: {
            organizationId,
            provider: "whatsapp",
            type: status === "error" ? "channel.auth_error" : "channel.recovered",
            status: status === "error" ? "error" : "ok",
            message: message ?? (status === "error" ? "Token del canal inválido — reautoriza WhatsApp" : "Canal reautorizado correctamente"),
          },
        });
      });
    } catch {
      /* best-effort */
    }
  }

  /** Plantillas APROBADAS del tenant (proyección local) — para bandeja y workflows. */
  @Get("templates/approved")
  approvedTemplates() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const rows = await tx.whatsappTemplate.findMany({ where: { status: "APPROVED" }, orderBy: { name: "asc" } });
      return {
        templates: rows.map((t) => {
          const body = (t.body as Record<string, any>) ?? {};
          const components = Array.isArray(body.components) ? body.components : [];
          return {
            id: t.id,
            name: t.name,
            language: t.language,
            category: t.category,
            bodyText: components.find((c: any) => c?.type === "BODY")?.text ?? "",
            variableFields: Array.isArray(body.variableFields) ? body.variableFields : [],
          };
        }),
      };
    });
  }

  /** Sincroniza AHORA las plantillas del canal desde Graph hacia la proyección local. */
  @Post(":id/templates/sync")
  async syncTemplates(@Param("id") id: string) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    const { wabaId, token, accountId, mappings } = await this.resolveWaba(ctx.organizationId, id);
    const { res, json } = await this.graphFetch(
      `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=200`,
      token,
    );
    if (!res.ok) throw new BadRequestException(json?.error?.message ?? `Meta respondió ${res.status}`);
    const synced = await this.persistTemplates(ctx.organizationId, accountId, (json?.data as any[]) ?? [], mappings);
    return { ok: true, synced };
  }

  /** Lista las plantillas de la WABA del canal (estado, categoría, idioma, contenido). */
  /**
   * Estado del interruptor de mensajes de plantilla para el tenant (panel de
   * Plantillas). Incluye el precio de activación (platform_setting) para el CTA
   * de contratación cuando la función no está incluida.
   */
  @Get("templates/entitlement")
  async templatesEntitlement() {
    const ctx = requireContext();
    const ent = await this.prisma.withTenant(ctx.organizationId, (tx) => getTemplatesEntitlement(tx));
    const priceRow = await this.prisma.admin.platformSetting.findUnique({ where: { key: "templatesActivation" } });
    let activation: { priceClp: number | null; priceUsd: number | null } = { priceClp: null, priceUsd: null };
    if (priceRow?.value) {
      try {
        const p = JSON.parse(priceRow.value);
        activation = { priceClp: typeof p.priceClp === "number" ? p.priceClp : null, priceUsd: typeof p.priceUsd === "number" ? p.priceUsd : null };
      } catch {
        /* valor corrupto → sin precio */
      }
    }
    return { ...ent, activation };
  }

  @Get(":id/templates")
  async listTemplates(@Param("id") id: string) {
    const ctx = requireContext();
    const env = getEnv();
    const { wabaId, token, accountId, mappings } = await this.resolveWaba(ctx.organizationId, id);
    const { res, json } = await this.graphFetch(
      `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates?fields=name,status,category,language,components,rejected_reason&limit=100`,
      token,
    );
    if (!res.ok) throw new BadRequestException(json?.error?.message ?? `Meta respondió ${res.status}`);
    // Cada vista del panel refresca también la proyección local (sync implícita).
    await this.persistTemplates(ctx.organizationId, accountId, (json?.data as any[]) ?? [], mappings).catch(() => 0);
    return {
      wabaId,
      templates: ((json?.data as any[]) ?? []).map((t) => ({
        id: t.id,
        name: t.name,
        status: t.status,
        category: t.category,
        language: t.language,
        rejectedReason: t.rejected_reason ?? null,
        components: t.components ?? [],
        variableFields: mappings[t.name]?.fields ?? null,
      })),
    };
  }

  /** Crea una plantilla en la WABA del canal (queda PENDING hasta que Meta la apruebe). */
  @Post(":id/templates")
  async createTemplate(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    const input = parse(createTemplateSchema, body);
    const varCount = bodyVariableCount(input.bodyText);
    if (varCount > 0 && (input.bodyExamples?.length ?? 0) < varCount) {
      throw new BadRequestException(`El cuerpo usa ${varCount} variable(s): entrega un valor de ejemplo por cada una`);
    }
    if (input.variableFields && input.variableFields.length !== varCount) {
      throw new BadRequestException(`El mapeo de campos (${input.variableFields.length}) no coincide con las variables del cuerpo (${varCount})`);
    }
    const { wabaId, token } = await this.resolveWaba(ctx.organizationId, id);

    const components: Record<string, unknown>[] = [];
    if (input.headerText) components.push({ type: "HEADER", format: "TEXT", text: input.headerText });
    components.push({
      type: "BODY",
      text: input.bodyText,
      ...(varCount > 0 ? { example: { body_text: [input.bodyExamples!.slice(0, varCount)] } } : {}),
    });
    if (input.footerText) components.push({ type: "FOOTER", text: input.footerText });
    if (input.quickReplies?.length) {
      components.push({ type: "BUTTONS", buttons: input.quickReplies.map((text) => ({ type: "QUICK_REPLY", text })) });
    }

    const { res, json } = await this.graphFetch(
      `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates`,
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: input.name, category: input.category, language: input.language, components }),
      },
    );
    if (!res.ok) {
      throw new BadRequestException(json?.error?.error_user_msg ?? json?.error?.message ?? `Meta respondió ${res.status}`);
    }
    await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      // Persistir el mapeo variable→campo en el config del canal (para el envío).
      if (input.variableFields?.length) {
        const channel = await tx.channelConnection.findUnique({ where: { id }, select: { config: true } });
        const config = ((channel?.config as object) ?? {}) as Record<string, unknown>;
        const templateMappings = ((config.templateMappings as object) ?? {}) as Record<string, unknown>;
        templateMappings[input.name] = { language: input.language, fields: input.variableFields };
        await tx.channelConnection.update({ where: { id }, data: { config: { ...config, templateMappings } as object } });
      }
      await tx.auditLog.create({
        data: {
          organizationId: ctx.organizationId,
          actorType: "user",
          actorId: ctx.userId,
          action: "channel.template_create",
          entityType: "channel_connection",
          entityId: id,
          after: { wabaId, name: input.name, category: input.category, language: input.language, fields: input.variableFields ?? [] },
        },
      });
    });
    return { ok: true, id: json?.id ?? null, status: json?.status ?? "PENDING", category: json?.category ?? input.category };
  }

  /** Elimina una plantilla por nombre (todas sus variantes de idioma). */
  @Delete(":id/templates/:name")
  async deleteTemplate(@Param("id") id: string, @Param("name") name: string) {
    const ctx = requirePermission("channels:write");
    const env = getEnv();
    if (!/^[a-z0-9_]+$/.test(name)) throw new BadRequestException("Nombre de plantilla inválido");
    const { wabaId, token } = await this.resolveWaba(ctx.organizationId, id);
    const { res, json } = await this.graphFetch(
      `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${encodeURIComponent(wabaId)}/message_templates?name=${encodeURIComponent(name)}`,
      token,
      { method: "DELETE" },
    );
    if (!res.ok) throw new BadRequestException(json?.error?.message ?? `Meta respondió ${res.status}`);
    await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      // Retirar el mapeo variable→campo de la plantilla eliminada.
      const channel = await tx.channelConnection.findUnique({ where: { id }, select: { config: true } });
      const config = ((channel?.config as object) ?? {}) as Record<string, unknown>;
      const templateMappings = ((config.templateMappings as object) ?? {}) as Record<string, unknown>;
      if (templateMappings[name]) {
        delete templateMappings[name];
        await tx.channelConnection.update({ where: { id }, data: { config: { ...config, templateMappings } as object } });
      }
      await tx.auditLog.create({
        data: {
          organizationId: ctx.organizationId,
          actorType: "user",
          actorId: ctx.userId,
          action: "channel.template_delete",
          entityType: "channel_connection",
          entityId: id,
          after: { wabaId, name },
        },
      });
    });
    return { ok: true };
  }

  /**
   * Elimina un canal por completo: borra sus números de WhatsApp, la WABA y su
   * credencial cifrada SI no le quedan números (no toca una WABA compartida), y
   * el propio canal. Las conversaciones históricas se conservan (la referencia al
   * canal es laxa). Así el sync de plantillas deja de tocar un número/token muerto.
   */
  @Delete(":id")
  async remove(@Param("id") id: string) {
    const ctx = requirePermission("channels:write");
    const resultado = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const channel = await tx.channelConnection.findFirst({ where: { id } });
      if (!channel) throw new NotFoundException("Canal no encontrado");
      // Instagram / Messenger: se apagan los activos de Meta EN LA MISMA transacción (no se borran:
      // son el historial de qué se conectó). Sin esto el próximo DM volvía a entrar y el worker
      // recreaba el canal roto. Ver `desconectar-red.ts`.
      const otros = await tx.channelConnection.findMany({ where: { id: { not: id }, type: { in: ["INSTAGRAM", "MESSENGER"] as any } }, select: { id: true, type: true, config: true } });
      const plan = planDeDesconexion(channel, otros);
      if (plan) {
        if (plan.apagarPagina && plan.pageId) {
          await tx.metaAsset.updateMany({ where: { organizationId: ctx.organizationId, kind: "page", externalId: plan.pageId }, data: { enabled: false } });
        }
        if (plan.igIds.length) {
          await tx.metaAsset.updateMany({ where: { organizationId: ctx.organizationId, kind: "instagram", externalId: { in: plan.igIds } }, data: { enabled: false } });
        }
        if (plan.apagarIgDeLaPagina && plan.pageId) {
          await tx.metaAsset.updateMany({
            where: { organizationId: ctx.organizationId, kind: "instagram", meta: { path: ["pageId"], equals: plan.pageId } },
            data: { enabled: false },
          });
        }
      }
      const phones = await tx.whatsappPhoneNumber.findMany({ where: { channelConnectionId: id }, select: { accountId: true } });
      const accountIds = [...new Set(phones.map((p) => p.accountId))];
      if (phones.length) await tx.whatsappPhoneNumber.deleteMany({ where: { organizationId: ctx.organizationId, channelConnectionId: id } });
      // Borra la WABA + credencial solo si ya no le quedan números (evita romper
      // otro canal que comparta la misma WABA).
      for (const accId of accountIds) {
        const remaining = await tx.whatsappPhoneNumber.count({ where: { accountId: accId } });
        if (remaining === 0) {
          const acc = await tx.whatsappAccount.findUnique({ where: { id: accId }, select: { credentialId: true } });
          await tx.whatsappAccount.delete({ where: { id: accId } });
          if (acc?.credentialId) await tx.integrationCredential.deleteMany({ where: { organizationId: ctx.organizationId, id: acc.credentialId } });
        }
      }
      await tx.channelConnection.delete({ where: { id } });
      await tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "channel.delete", entityType: "channel_connection", entityId: id, after: { name: channel.name } },
      });
      return { plan };
    });
    // Fuera de la transacción y best-effort: si Meta falla, queda un evento `warning` y la
    // desconexión de nuestro lado ya está hecha (los DMs que lleguen se descartan).
    if (resultado.plan?.desuscribir && resultado.plan.pageId) {
      await desuscribirPagina(this.prisma, ctx.organizationId, resultado.plan.pageId);
    }
    return { ok: true };
  }
}
