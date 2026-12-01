import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from "@nestjs/common";
import { z } from "zod";
import { brandOf, fetchGraphWithProof, getEnv } from "@conversia/config";
import { CONVERSIONES_POR_DEFECTO, puedeEnviarAlgo, reglasAlGuardar } from "@conversia/agents";
import { QUEUE_NAMES } from "@conversia/types";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { encryptSecret } from "../common/crypto";
import { requireContext } from "../tenancy/context";
import { requirePermission } from "../tenancy/permissions";

const leadMappingSchema = z.object({
  mappings: z.array(z.object({ source: z.string().min(1), target: z.string().min(1) })).max(30),
  config: z
    .object({
      clinicId: z.string().nullable().optional(),
      agentSlug: z.string().nullable().optional(),
      leadStatusCode: z.string().nullable().optional(),
      tags: z.array(z.string()).max(10).optional(),
    })
    .passthrough(),
  active: z.boolean().default(true),
});

const eventMappingSchema = z.object({
  /** Pixel del navegador para el mini-sitio. Solo digitos: viaja a un `<script>` de Meta. */
  pixelId: z
    .string()
    .regex(/^[0-9]{8,24}$/, "El Pixel son solo numeros (entre 8 y 24)")
    .nullable()
    .optional(),
  datasetId: z.string().nullable().optional(),
  /** token del dataset GENERAL (write-only: se cifra y JAMAS se devuelve);
   *  string = rotar, null = quitar, undefined = mantener */
  datasetToken: z.string().nullable().optional(),
  /** dataset EXCLUSIVO del CRM (embudo lead.*); null = usa datasetId */
  crmDatasetId: z.string().nullable().optional(),
  /** token del dataset del CRM (write-only: se cifra y JAMÁS se devuelve);
   *  string = rotar, null = quitar, undefined = mantener */
  crmDatasetToken: z.string().nullable().optional(),
  testEventCode: z.string().nullable().optional(),
  active: z.boolean().default(false),
  rules: z
    .array(
      z.object({
        source: z.string().min(1), // p.ej. "lead.status_changed:agenda" | "lead.created" | "appointment.created"
        dest: z.string().min(1), // p.ej. "AppointmentScheduled" | "Lead" | "Purchase"
        value: z.number().nullable().optional(),
        currency: z.string().nullable().optional(),
        active: z.boolean().default(true),
      }),
    )
    .max(30),
});

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => i.message).join("; "));
  return r.data;
}

/** Centro de integraciones Meta Business Suite (por tenant). */
@Controller("integrations/meta")
export class MetaController {
  constructor(
    private prisma: PrismaService,
    private queues: QueueService,
  ) {}

  @Get()
  overview() {
    const ctx = requireContext();
    const env = getEnv();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const [connection, assets, numbers, channels, leadMapping, eventMapping, recentEvents] = await Promise.all([
        tx.metaBusinessConnection.findUnique({ where: { organizationId: ctx.organizationId } }),
        tx.metaAsset.findMany({ orderBy: [{ kind: "asc" }, { createdAt: "asc" }] }),
        tx.whatsappPhoneNumber.findMany(),
        tx.channelConnection.findMany({ where: { type: "WHATSAPP_CLOUD" } }),
        tx.metaFieldMapping.findFirst({ where: { formExternalId: null } }),
        tx.metaEventMapping.findUnique({ where: { organizationId: ctx.organizationId } }),
        tx.integrationEvent.findMany({
          where: { provider: { in: ["meta", "lead_ads", "capi", "whatsapp"] } },
          orderBy: { createdAt: "desc" },
          take: 15,
        }),
      ]);

      const defaultMapping = leadMapping;
      const byKind = (kind: string) => assets.filter((a) => a.kind === kind);
      const checklist = {
        connected: connection?.status === "CONNECTED",
        pageSelected: byKind("page").some((a) => a.enabled),
        wabaLinked: byKind("waba").length > 0 || numbers.length > 0,
        phoneConnected: numbers.length > 0 || byKind("phone_number").some((a) => a.enabled),
        webhookConfigured: true, // el endpoint /webhooks/whatsapp existe y valida firma
        leadFormsSubscribed: byKind("lead_form").some((a) => a.enabled),
        leadMappingReady: Boolean(defaultMapping?.active),
        datasetConfigured: Boolean(eventMapping?.datasetId),
        capiReady: Boolean(eventMapping?.active && eventMapping?.datasetId),
      };

      return {
        connection: connection
          ? {
              status: connection.status,
              mode: connection.mode,
              businessId: connection.businessId,
              businessName: connection.businessName,
              lastError: connection.lastError,
              updatedAt: connection.updatedAt,
            }
          : null,
        embeddedSignup: {
          // Embedded Signup real requiere app de Meta aprobada + config id.
          available: Boolean(env.META_APP_SECRET && process.env.META_APP_ID && process.env.META_CONFIG_ID),
          pendingReason:
            "Requiere app de Meta verificada con Embedded Signup aprobado (META_APP_ID + META_CONFIG_ID). Mientras tanto usa conexión manual o simulación de desarrollo.",
        },
        mockAllowed: !process.env.META_APP_ID,
        assets: {
          pages: byKind("page"),
          adAccounts: byKind("ad_account"),
          wabas: byKind("waba"),
          phoneNumbers: byKind("phone_number"),
          instagram: byKind("instagram"),
          datasets: byKind("dataset"),
          leadForms: byKind("lead_form"),
        },
        whatsapp: {
          numbers: numbers.map((n) => ({ id: n.id, phoneNumberId: n.phoneNumberId, displayPhone: n.displayPhone, status: n.status })),
          channels: channels.map((c) => ({ id: c.id, name: c.name, status: c.status })),
        },
        leadMapping: defaultMapping
          ? { mappings: defaultMapping.mappings, config: defaultMapping.config, active: defaultMapping.active }
          : null,
        eventMapping: eventMapping
          ? {
              datasetId: eventMapping.datasetId,
              testEventCode: eventMapping.testEventCode,
              rules: eventMapping.rules,
              active: eventMapping.active,
            }
          : null,
        checklist,
        recentEvents,
      };
    });
  }

  /**
   * Conexión simulada de DESARROLLO (mode=MOCK, siempre etiquetada así en UI).
   * Solo permitida mientras no exista app real configurada (META_APP_ID).
   */
  @Post("mock-connect")
  mockConnect() {
    const ctx = requirePermission("integrations:write");
    if (process.env.META_APP_ID) {
      throw new BadRequestException("Hay una app de Meta configurada: usa la conexión real");
    }
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const connection = await tx.metaBusinessConnection.upsert({
        where: { organizationId: ctx.organizationId },
        update: { status: "CONNECTED", mode: "MOCK", businessName: "Negocio DEMO (simulado)", lastError: null },
        create: {
          organizationId: ctx.organizationId,
          status: "CONNECTED",
          mode: "MOCK",
          businessId: "demo-business",
          businessName: "Negocio DEMO (simulado)",
          connectedById: ctx.userId,
        },
      });
      const demoAssets = [
        { kind: "page", externalId: "demo-page-1", name: "Página DEMO Clínica" },
        { kind: "ad_account", externalId: "act_demo1", name: "Cuenta publicitaria DEMO" },
        { kind: "waba", externalId: "demo-waba-1", name: "WABA DEMO" },
        { kind: "phone_number", externalId: "demo-phone-1", name: "+56 9 DEMO" },
        { kind: "dataset", externalId: "demo-dataset-1", name: "Dataset conversiones DEMO" },
        { kind: "lead_form", externalId: "demo-form-implantes", name: "Formulario DEMO Implantes", meta: { pageId: "demo-page-1" } },
        { kind: "lead_form", externalId: "demo-form-ortodoncia", name: "Formulario DEMO Ortodoncia", meta: { pageId: "demo-page-1" } },
      ];
      for (const a of demoAssets) {
        await tx.metaAsset.upsert({
          where: {
            organizationId_kind_externalId: {
              organizationId: ctx.organizationId,
              kind: a.kind,
              externalId: a.externalId,
            },
          },
          update: { name: a.name },
          create: {
            organizationId: ctx.organizationId,
            connectionId: connection.id,
            kind: a.kind,
            externalId: a.externalId,
            name: a.name,
            meta: (a as any).meta ?? {},
          },
        });
      }
      await tx.integrationEvent.create({
        data: {
          organizationId: ctx.organizationId,
          provider: "meta",
          type: "connection.mock",
          status: "warning",
          message: "Conexión SIMULADA de desarrollo creada (no envía ni recibe datos reales de Meta)",
        },
      });
      return { ok: true, mode: "MOCK" };
    });
  }

  /** Registra una conexión manual (los ids/token ya cargados vía Canales).
   *  `accessToken` (opcional) se cifra y queda como credencial PROPIA de la
   *  conexión: la usan Conversions API y Lead Ads en vez del token global —
   *  necesario cuando el global no tiene esos permisos (p. ej.
   *  whatsapp_business_manage_events). Reenviar con token = rotarlo. */
  @Post("manual-connect")
  manualConnect(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(
      z.object({
        businessId: z.string().optional(),
        businessName: z.string().optional(),
        accessToken: z.string().trim().min(10).optional(),
      }),
      body ?? {},
    );
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      let credentialId: string | undefined;
      if (input.accessToken) {
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "meta",
            label: "Token conexión manual Meta",
            ciphertext: encryptSecret(input.accessToken),
          },
        });
        credentialId = credential.id;
      }
      const connection = await tx.metaBusinessConnection.upsert({
        where: { organizationId: ctx.organizationId },
        update: {
          status: "CONNECTED",
          mode: "MANUAL",
          businessId: input.businessId,
          businessName: input.businessName,
          lastError: null,
          ...(credentialId ? { credentialId } : {}),
        },
        create: {
          organizationId: ctx.organizationId,
          status: "CONNECTED",
          mode: "MANUAL",
          businessId: input.businessId,
          businessName: input.businessName ?? "Conexión manual",
          connectedById: ctx.userId,
          ...(credentialId ? { credentialId } : {}),
        },
      });
      // Deriva activos desde los números ya conectados en Canales
      const accounts = await tx.whatsappAccount.findMany({ include: { phoneNumbers: true } });
      for (const acc of accounts) {
        await tx.metaAsset.upsert({
          where: { organizationId_kind_externalId: { organizationId: ctx.organizationId, kind: "waba", externalId: acc.wabaId } },
          update: { name: acc.name },
          create: { organizationId: ctx.organizationId, connectionId: connection.id, kind: "waba", externalId: acc.wabaId, name: acc.name },
        });
        for (const n of acc.phoneNumbers) {
          await tx.metaAsset.upsert({
            where: { organizationId_kind_externalId: { organizationId: ctx.organizationId, kind: "phone_number", externalId: n.phoneNumberId } },
            update: { name: n.displayPhone },
            create: { organizationId: ctx.organizationId, connectionId: connection.id, kind: "phone_number", externalId: n.phoneNumberId, name: n.displayPhone },
          });
        }
      }
      return { ok: true, mode: "MANUAL" };
    });
  }

  /** Inspecciona un token contra Graph: permisos otorgados + cuentas publicitarias. */
  private async inspectToken(token: string): Promise<{ scopes: string[]; adAccounts: { id: string; name: string; status: number }[]; name: string | null }> {
    const v = getEnv().META_GRAPH_VERSION;
    const g = async (path: string) => {
      // proof con fallback: el token puede ser de la app principal o de TuBot CRM
      const res = await fetchGraphWithProof(`https://graph.facebook.com/${v}/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`, token);
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error?.message ?? `Graph ${res.status}`);
      return json;
    };
    const [me, perms, accounts] = await Promise.all([
      g("me?fields=name").catch(() => ({})),
      g("me/permissions"),
      g("me/adaccounts?fields=id,name,account_status&limit=200").catch(() => ({ data: [] })),
    ]);
    const scopes: string[] = (perms.data ?? []).filter((p: any) => p.status === "granted").map((p: any) => String(p.permission));
    const adAccounts = (accounts.data ?? []).map((a: any) => ({ id: String(a.id), name: String(a.name ?? a.id), status: Number(a.account_status ?? 0) }));
    return { scopes, adAccounts, name: me.name ?? null };
  }

  /** Valida un token (dry-run): muestra permisos y cuentas publicitarias, sin guardar. */
  @Post("token/validate")
  async validateToken(@Body() body: unknown) {
    requirePermission("integrations:write");
    const input = parse(z.object({ accessToken: z.string().trim().min(20) }), body ?? {});
    try {
      const info = await this.inspectToken(input.accessToken);
      return {
        ok: true,
        ...info,
        hasAdsRead: info.scopes.includes("ads_read"),
        hasBusinessManagement: info.scopes.includes("business_management"),
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Guarda un token de Usuario del Sistema (permanente) como conexión Meta. */
  @Post("token/connect")
  async connectToken(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(z.object({ accessToken: z.string().trim().min(20), adAccountIds: z.array(z.string()).optional() }), body ?? {});
    const info = await this.inspectToken(input.accessToken).catch((e) => {
      throw new BadRequestException(`Token inválido: ${(e as Error).message}`);
    });
    if (!info.scopes.includes("ads_read") && info.adAccounts.length === 0) {
      throw new BadRequestException("El token no trae ads_read ni acceso a cuentas publicitarias. Revisa los permisos del Usuario del Sistema en Business Manager.");
    }
    const pick = input.adAccountIds?.length ? info.adAccounts.filter((a) => input.adAccountIds!.includes(a.id)) : info.adAccounts;
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const credential = await tx.integrationCredential.create({
        data: { organizationId: ctx.organizationId, provider: "meta", label: "Token Usuario del Sistema (Meta)", ciphertext: encryptSecret(input.accessToken) },
      });
      const connection = await tx.metaBusinessConnection.upsert({
        where: { organizationId: ctx.organizationId },
        update: { status: "CONNECTED", mode: "MANUAL", businessName: info.name ?? "Cuenta Meta", appScopes: info.scopes, credentialId: credential.id, lastError: null },
        create: { organizationId: ctx.organizationId, status: "CONNECTED", mode: "MANUAL", businessName: info.name ?? "Cuenta Meta", appScopes: info.scopes, credentialId: credential.id, connectedById: ctx.userId },
      });
      for (const a of pick) {
        await tx.metaAsset.upsert({
          where: { organizationId_kind_externalId: { organizationId: ctx.organizationId, kind: "ad_account", externalId: a.id } },
          update: { name: a.name, enabled: true },
          create: { organizationId: ctx.organizationId, connectionId: connection.id, kind: "ad_account", externalId: a.id, name: a.name, enabled: true },
        });
      }
      await tx.integrationEvent.create({
        data: { organizationId: ctx.organizationId, provider: "meta", type: "connection.token", status: "ok", message: `Token cargado: ${info.scopes.length} permisos, ${pick.length} cuenta(s) publicitaria(s).` },
      });
      return { ok: true, scopes: info.scopes, adAccounts: pick.length, hasAdsRead: info.scopes.includes("ads_read") };
    });
  }

  @Post("disconnect")
  disconnect() {
    const ctx = requirePermission("integrations:write");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      await tx.metaBusinessConnection.updateMany({
        where: { organizationId: ctx.organizationId },
        data: { status: "DISCONNECTED" },
      });
      await tx.integrationEvent.create({
        data: { organizationId: ctx.organizationId, provider: "meta", type: "connection.disconnected", status: "warning", message: "Conexión Meta desconectada por el usuario" },
      });
      return { ok: true };
    });
  }

  @Patch("assets/:id")
  toggleAsset(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(z.object({ enabled: z.boolean() }), body);
    return this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaAsset.update({ where: { id }, data: { enabled: input.enabled } }),
    );
  }

  // ---------------- Lead Ads: mapeo de campos ----------------

  @Get("lead-mapping")
  getLeadMapping() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const row = await tx.metaFieldMapping.findFirst({ where: { formExternalId: null } });
      return (
        row ?? {
          mappings: [
            { source: "full_name", target: "firstName" },
            { source: "phone_number", target: "phone" },
            { source: "email", target: "email" },
          ],
          config: { tags: ["meta-lead"] }, // sin leadStatusCode: el worker usa la primera etapa OPEN del tenant
          active: false,
        }
      );
    });
  }

  @Put("lead-mapping")
  putLeadMapping(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(leadMappingSchema, body);
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const existing = await tx.metaFieldMapping.findFirst({ where: { formExternalId: null } });
      const data = { mappings: input.mappings, config: input.config as object, active: input.active };
      if (existing) return tx.metaFieldMapping.update({ where: { id: existing.id }, data });
      return tx.metaFieldMapping.create({ data: { organizationId: ctx.organizationId, formExternalId: null, ...data } });
    });
  }

  /** Simula la recepción de un lead de Meta por el pipeline REAL (worker). */
  @Post("lead-test")
  async leadTest() {
    const ctx = requirePermission("integrations:write");
    // Creación SÍNCRONA y DIRECTA bajo la organización autenticada: el lead de
    // prueba se crea aquí, en el tenant que lo pide, y JAMÁS puede enrutarse a
    // otra organización (antes iba por la cola de webhooks, cuyo enrutador podía
    // elegir otro tenant por los ids DEMO compartidos). Devuelve el lead creado
    // para confirmación inmediata; el ciclo (flujos + CAPI) se dispara igual con
    // el evento lead.created de abajo, así se valida la conexión de punta a punta.
    const leadgenId = `test-lead-${Date.now()}`;
    const phone = "56955556666";
    const created = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const metaLead = { leadgenId, formId: "demo-form-implantes", source: "test" };
      // Contacto: reutiliza el existente (aunque estuviera dado de baja) o crea.
      const existing = await tx.contact.findFirst({ where: { phone } });
      const contact = existing
        ? await tx.contact.update({
            where: { id: existing.id },
            data: {
              deletedAt: null,
              firstName: existing.firstName ?? "Lead Prueba",
              lastName: existing.lastName ?? "Meta",
              email: existing.email ?? "lead.prueba@example.com",
              attributes: { ...((existing.attributes as object) ?? {}), metaLead },
            },
          })
        : await tx.contact.create({
            data: {
              organizationId: ctx.organizationId,
              firstName: "Lead Prueba",
              lastName: "Meta",
              phone,
              email: "lead.prueba@example.com",
              source: "meta_lead_ads",
              acquisitionSource: "ad",
              firstContactAt: new Date(),
              attributes: { metaLead },
            },
          });
      // Etapa inicial: primera OPEN activa, o cualquier activa (visible en el tablero).
      const status =
        (await tx.leadStatus.findFirst({ where: { category: "OPEN", active: true }, orderBy: { order: "asc" } })) ??
        (await tx.leadStatus.findFirst({ where: { active: true }, orderBy: { order: "asc" } }));
      if (!status) return { contactId: contact.id, leadId: null, stage: null as string | null };
      const lead = await tx.lead.create({
        data: {
          organizationId: ctx.organizationId,
          contactId: contact.id,
          statusId: status.id,
          meta: { source: "meta_lead_ads", formId: "demo-form-implantes", leadgenId },
        },
      });
      await tx.integrationEvent.create({
        data: {
          organizationId: ctx.organizationId,
          provider: "lead_ads",
          type: "lead.received",
          message: `Lead de prueba: Lead Prueba Meta (${phone}) → etapa «${status.name}»`,
          payload: { leadgenId, formId: "demo-form-implantes", contactId: contact.id } as object,
        },
      });
      return { contactId: contact.id, leadId: lead.id, stage: status.name };
    });

    if (!created.leadId) {
      throw new BadRequestException(
        "El contacto de prueba se creó pero NO hay ninguna etapa ACTIVA en el ciclo de vida: actívala en Configuración → Etapas para que el lead aparezca en el tablero.",
      );
    }

    // Cierra el ciclo como un lead real: dispara flujos (trigger lead_created) y
    // el envío CAPI al dataset (regla source "lead.created"), vía la cola events.
    await this.queues.events.add("emit", {
      organizationId: ctx.organizationId,
      type: "lead.created",
      contactId: created.contactId,
      data: { source: "meta_lead_ads", formId: "demo-form-implantes", contactId: created.contactId },
      occurredAt: new Date().toISOString(),
    });

    return {
      ok: true,
      contactId: created.contactId,
      leadId: created.leadId,
      stage: created.stage,
      detail: `Lead de prueba creado en tu organización, etapa «${created.stage}». Ábrelo en el CRM y cámbialo de estado para validar el envío al dataset (Conversiones).`,
    };
  }

  // Lead Ads (páginas/formularios) vive en la integración SEPARADA
  // `integrations/meta-crm` (app de Meta propia + token propio por tenant).

  // ---------------- Conversions API: mapeo de eventos ----------------

  @Get("event-mapping")
  getEventMapping() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const row = await tx.metaEventMapping.findUnique({ where: { organizationId: ctx.organizationId } });
      const org = await tx.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true } });
      const esConversia = brandOf(org).key === "conversia";
      if (!row) {
        return {
          pixelId: null,
          datasetId: null,
          crmDatasetId: null,
          hasDatasetToken: false,
          hasCrmDatasetToken: false,
          testEventCode: null,
          active: false,
          // La sugerencia depende de por dónde le llegan los clientes. En conversia es el chat
          // (escribió → Lead, reservó → Schedule); en TuBot, los formularios de Lead Ads. Antes
          // se devolvía la lista del CRM a todos, y una cuenta de Conversia que la guardaba tal
          // cual quedaba con tres reglas que en su plataforma no ocurren nunca.
          rules: esConversia
            ? CONVERSIONES_POR_DEFECTO
            : [
                { source: "lead.created", dest: "Lead", active: true },
                { source: "lead.status_changed:schedule", dest: "Schedule", active: true },
                { source: "appointment.created", dest: "Schedule", active: false },
              ],
          puedeEnviar: false,
        };
      }
      // El token JAMÁS vuelve al navegador — solo el hecho de que existe.
      const { crmDatasetCredentialId, datasetCredentialId, ...rest } = row;
      return {
        ...rest,
        hasDatasetToken: Boolean(datasetCredentialId),
        hasCrmDatasetToken: Boolean(crmDatasetCredentialId),
        // Si la medición está encendida pero ninguna regla puede disparar, NO está midiendo. La
        // pantalla necesita esto para no poner el sello de «midiendo» sobre un silencio: el
        // botón de prueba va en modo directo y responde OK igual, así que sin este dato el
        // cliente tiene dos señales verdes y cero conversiones.
        puedeEnviar: esConversia ? puedeEnviarAlgo(rest.rules as never) : null,
      };
    });
  }

  @Put("event-mapping")
  putEventMapping(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(eventMappingSchema, body);
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      // QUE ENCENDER LA MEDICIÓN DE VERDAD MIDA ALGO.
      //
      // `emitPlatformEvent` solo encola si una regla ACTIVA coincide con el hecho que pasó, y
      // las reglas que traía esta pantalla son del mundo CRM (`lead.created`,
      // `lead.status_changed:*`): en una cuenta de Conversia, donde el cliente llega por
      // WhatsApp, ninguna de esas ocurre nunca. El cliente pegaba su conjunto de datos y su
      // token, marcaba la casilla, la tarjeta decía «midiendo» y no salía una sola conversión.
      //
      // Así que si queda encendida y muda, se agregan las conversiones que SÍ le pasan a un
      // negocio que atiende por chat (escribió → Lead, reservó → Schedule). Solo AGREGA y solo
      // si falta: una regla que el cliente apagó a propósito se queda apagada.
      //
      // SOLO para la marca conversia. TuBot está en producción con su embudo de formularios y
      // sus reglas son correctas para él; completárselas le empezaría a mandar un Lead por cada
      // conversación de WhatsApp, que no es lo que tiene vendido.
      const org = await tx.organization.findUnique({ where: { id: ctx.organizationId }, select: { brand: true } });
      const reglas =
        brandOf(org).key === "conversia"
          ? reglasAlGuardar({ reglas: input.rules, activa: input.active === true })
          : input.rules;
      // Token del dataset del CRM: cifrado en integration_credentials.
      // undefined = mantener el actual; string = rotar; null = quitar.
      const credPatch: { crmDatasetCredentialId?: string | null; datasetCredentialId?: string | null } = {};
      // Token del dataset GENERAL (el que carga el cliente de Conversia desde Ajustes).
      if (typeof input.datasetToken === "string" && input.datasetToken.trim()) {
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "meta",
            label: "Token del conjunto de datos (Conversions API)",
            ciphertext: encryptSecret(input.datasetToken.trim()),
          },
        });
        credPatch.datasetCredentialId = credential.id;
      } else if (input.datasetToken === null) {
        credPatch.datasetCredentialId = null;
      }
      if (typeof input.crmDatasetToken === "string" && input.crmDatasetToken.trim()) {
        const credential = await tx.integrationCredential.create({
          data: {
            organizationId: ctx.organizationId,
            provider: "meta",
            label: "Token del dataset del CRM (Conversions API)",
            ciphertext: encryptSecret(input.crmDatasetToken.trim()),
          },
        });
        credPatch.crmDatasetCredentialId = credential.id;
      } else if (input.crmDatasetToken === null) {
        credPatch.crmDatasetCredentialId = null;
      }
      const row = await tx.metaEventMapping.upsert({
        where: { organizationId: ctx.organizationId },
        update: {
          pixelId: input.pixelId ?? null,
          datasetId: input.datasetId ?? null,
          crmDatasetId: input.crmDatasetId ?? null,
          testEventCode: input.testEventCode ?? null,
          rules: reglas,
          active: input.active,
          ...credPatch,
        },
        create: {
          organizationId: ctx.organizationId,
          pixelId: input.pixelId ?? null,
          datasetId: input.datasetId ?? null,
          crmDatasetId: input.crmDatasetId ?? null,
          testEventCode: input.testEventCode ?? null,
          rules: reglas,
          active: input.active,
          crmDatasetCredentialId: credPatch.crmDatasetCredentialId ?? null,
          datasetCredentialId: credPatch.datasetCredentialId ?? null,
        },
      });
      const { crmDatasetCredentialId, datasetCredentialId, ...rest } = row;
      return {
        ...rest,
        hasDatasetToken: Boolean(datasetCredentialId),
        hasCrmDatasetToken: Boolean(crmDatasetCredentialId),
        puedeEnviar: brandOf(org).key === "conversia" ? puedeEnviarAlgo(rest.rules as never) : null,
      };
    });
  }

  /**
   * Encola un evento de prueba hacia Meta CAPI. Va en modo DIRECTO (eventName
   * "Lead"), así verifica dataset + token + test_event_code aunque el tenant
   * todavía no haya configurado reglas source→evento. Con test_event_code el
   * evento aparece en la pestaña "Eventos de prueba" del Events Manager.
   */
  @Post("capi-test")
  async capiTest(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(
      z.object({
        eventName: z.string().min(1).max(60).optional(),
        /** "crm" prueba el dataset EXCLUSIVO del CRM; por defecto el general/WABA */
        target: z.enum(["crm", "general"]).optional(),
      }),
      body ?? {},
    );
    const mapping = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaEventMapping.findUnique({ where: { organizationId: ctx.organizationId } }),
    );
    const targetDataset = input.target === "crm" ? (mapping?.crmDatasetId ?? mapping?.datasetId) : mapping?.datasetId;
    if (!targetDataset) {
      throw new BadRequestException("Configura primero el dataset de conversiones en la pestaña Conversiones");
    }
    await this.queues.capi.add("test", {
      organizationId: ctx.organizationId,
      // source lead.created → el worker lo enruta al dataset del CRM
      source: input.target === "crm" ? "lead.created" : "test",
      eventName: input.eventName ?? "Lead",
      contactPhone: "+56955556666",
      test: true,
      occurredAt: new Date().toISOString(),
    });
    return {
      ok: true,
      detail: mapping?.testEventCode
        ? "Evento de prueba enviado — míralo en la pestaña «Eventos de prueba» del Events Manager (y en Actividad)."
        : "Evento de prueba enviado. Sugerencia: define un test_event_code para verlo en tiempo real en «Eventos de prueba» del Events Manager.",
    };
  }

  /**
   * Envío de datos de PRODUCCIÓN al dataset del CRM: reenvía la conversión de
   * TODOS los leads que hoy están en una etapa (equivalente a «Enviar Schedule
   * CRM a AGENDADO pendientes»). Cada lead viaja con su lead_id/teléfono/email
   * reales por el mismo pipeline (action_source system_generated). Sirve para
   * arrancar la señal del embudo sin esperar nuevos cambios de etapa.
   */
  @Post("capi-backfill")
  async capiBackfill(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const input = parse(z.object({ stageCode: z.string().min(1) }), body ?? {});
    const mapping = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaEventMapping.findUnique({ where: { organizationId: ctx.organizationId } }),
    );
    const rules = ((mapping?.rules as any[]) ?? []).filter((r) => r?.active);
    const rule = rules.find((r) => r?.source === `lead.status_changed:${input.stageCode}`);
    if (!rule) {
      throw new BadRequestException(
        `No hay una regla activa para la etapa «${input.stageCode}». Genera el embudo o agrega la regla en Conversiones.`,
      );
    }
    // Leads que hoy están en esa etapa (con su contacto para resolver identidad).
    const leads = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.lead.findMany({
        where: { status: { code: input.stageCode } },
        select: { id: true, contactId: true, contact: { select: { attributes: true } } },
        take: 500,
      }),
    );
    if (leads.length === 0) {
      return { ok: true, queued: 0, detail: "No hay leads en esa etapa para reenviar." };
    }
    const now = new Date().toISOString();
    for (const lead of leads) {
      const metaLead = (lead.contact?.attributes as Record<string, any> | null)?.metaLead;
      await this.queues.capi.add("backfill", {
        organizationId: ctx.organizationId,
        source: `lead.status_changed:${input.stageCode}`,
        eventName: rule.dest,
        contactId: lead.contactId,
        leadId: lead.id,
        leadgenId: metaLead?.leadgenId ? String(metaLead.leadgenId) : null,
        occurredAt: now,
      });
    }
    return {
      ok: true,
      queued: leads.length,
      detail: `Encolados ${leads.length} evento(s) «${rule.dest}» al dataset del CRM — revisa el Registro de envíos.`,
    };
  }

  // ------------------------- Catálogo de anuncios -------------------------

  /** Cuentas publicitarias del tenant (para elegir cuáles sincroniza). */
  @Get("ads/accounts")
  async adAccounts() {
    const ctx = requirePermission("integrations:read");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const [accounts, connection] = await Promise.all([
        tx.metaAsset.findMany({ where: { kind: "ad_account" }, orderBy: { name: "asc" } }),
        tx.metaBusinessConnection.findUnique({ where: { organizationId: ctx.organizationId } }),
      ]);
      const scopes: string[] = Array.isArray(connection?.appScopes) ? (connection!.appScopes as string[]) : [];
      return {
        connected: connection?.status === "CONNECTED",
        // ads_read es lo que habilita listar/sincronizar anuncios (App Review en prod).
        canReadAds: scopes.includes("ads_read"),
        accounts: accounts.map((a) => ({ id: a.id, externalId: a.externalId, name: a.name, enabled: a.enabled })),
      };
    });
  }

  /** Dispara una sincronización del catálogo de anuncios (botón "Sincronizar ahora"). */
  @Post("ads/sync")
  async adsSync() {
    const ctx = requirePermission("integrations:write");
    const connection = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaBusinessConnection.findUnique({ where: { organizationId: ctx.organizationId } }),
    );
    if (connection?.status !== "CONNECTED") {
      throw new BadRequestException("Conecta Meta y autoriza los anuncios (ads_read) antes de sincronizar.");
    }
    await this.queues.sync.add("meta_ads_sync", { organizationId: ctx.organizationId, kind: "meta_ads_sync", payload: {} });
    return { ok: true, detail: "Sincronización encolada — el catálogo se actualizará en unos segundos." };
  }

  /**
   * Árbol del catálogo para el trigger: campaña → conjunto → anuncio, con nombres,
   * estado (activo/pausado), si es Click-to-WhatsApp y si sigue disponible.
   */
  @Get("ads/catalog")
  async adsCatalog(@Query("adAccountId") adAccountId?: string) {
    const ctx = requirePermission("integrations:read");
    const ads = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaAd.findMany({
        where: adAccountId ? { adAccountId } : {},
        orderBy: [{ campaignName: "asc" }, { adsetName: "asc" }, { adName: "asc" }],
      }),
    );
    // Agrupa en árbol campaña → conjunto → anuncio.
    const campaigns = new Map<string, any>();
    for (const a of ads) {
      let c = campaigns.get(a.campaignId);
      if (!c) {
        c = { id: a.campaignId, name: a.campaignName, objective: a.objective, adsets: new Map<string, any>() };
        campaigns.set(a.campaignId, c);
      }
      let s = c.adsets.get(a.adsetId);
      if (!s) {
        s = { id: a.adsetId, name: a.adsetName, ads: [] as any[] };
        c.adsets.set(a.adsetId, s);
      }
      s.ads.push({ id: a.adExternalId, name: a.adName, status: a.status, isCtwa: a.isCtwa, available: a.available });
    }
    const tree = [...campaigns.values()].map((c) => ({
      id: c.id, name: c.name, objective: c.objective,
      adsets: [...c.adsets.values()],
    }));
    const lastSyncedAt = ads.reduce<string | null>((max, a) => {
      const t = a.lastSyncedAt.toISOString();
      return !max || t > max ? t : max;
    }, null);
    return { total: ads.length, lastSyncedAt, campaigns: tree };
  }
}
