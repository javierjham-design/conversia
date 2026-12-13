import { BadRequestException, Body, ConflictException, Controller, Get, Param, Post, Query, Res, ServiceUnavailableException } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { brandOf, fetchGraphWithProof, getEnv, graphUrl } from "@conversia/config";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { decryptSecret, encryptSecret } from "../common/crypto";
import { requirePermission } from "../tenancy/permissions";
import { signState, verifyState } from "./oauth.controller";
import { firmarEstado, marcaSinVerificar, rutaDeRetornoValida, urlDeVuelta, verificarEstado, type PropositoOAuth } from "./meta-oauth-state";
import { hashDelNonce, motivoDeRechazo, noncesOAuth, nuevoNonce } from "./oauth-nonce";
import { assignPublishedAgentToChannelsSafe } from "../agents/assign-agent-to-channels";
import { MENSAJE_PAGINA_TOMADA, duenoAjenoDeLaPagina, esChoqueDeUnicidad, registrarConflicto } from "./propiedad-pagina";

// Scopes que necesita el CRM de Lead Ads (acceso estándar alcanza para los
// activos del propio Business del token).
const REQUIRED_SCOPES = ["pages_show_list", "leads_retrieval"];
/**
 * C1 — permisos para MENSAJERÍA (Instagram DM + Messenger). `leads_retrieval` NO va: un
 * cliente que solo quiere responder sus DM no tiene por qué autorizar sus formularios.
 */
const MESSAGING_SCOPES = ["pages_show_list", "pages_messaging", "pages_manage_metadata", "instagram_basic", "instagram_manage_messages"];
/** Lo mínimo sin lo cual la conexión de mensajería no sirve para nada. */
const MESSAGING_REQUIRED = ["pages_show_list", "pages_messaging"];
const RECOMMENDED_SCOPES = ["pages_manage_metadata", "pages_manage_ads", "pages_read_engagement", "business_management"];

/**
 * Integración «Meta CRM» (Lead Ads → CRM → dataset), SEPARADA de la conexión
 * Meta general del tenant (ads/CAPI/WhatsApp): app de Meta distinta ("TuBot
 * CRM"), token distinto y conexión propia (`meta_crm_connections`) — conectar
 * o desconectar el CRM jamás toca la otra integración. El webhook de leads y
 * la lectura/CAPI del worker prefieren este token y caen al general si no hay.
 */
@Controller("integrations/meta-crm")
export class MetaCrmController {
  constructor(
    private prisma: PrismaService,
    private queues: QueueService,
  ) {}

  private async graph(path: string, token: string, init?: RequestInit): Promise<any> {
    const v = getEnv().META_GRAPH_VERSION;
    const res = await fetchGraphWithProof(
      `https://graph.facebook.com/${v}/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`,
      token,
      init,
    );
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new BadRequestException(json?.error?.message ?? `Graph ${res.status}`);
    return json;
  }

  /** Token de la conexión Meta CRM del tenant (NO usa la conexión general). */
  private async crmToken(orgId: string): Promise<string> {
    const token = await this.prisma.withTenant(orgId, async (tx) => {
      const conn = await tx.metaCrmConnection.findUnique({ where: { organizationId: orgId } });
      if (conn?.status === "CONNECTED" && conn.credentialId) {
        const cred = await tx.integrationCredential.findUnique({ where: { id: conn.credentialId } });
        if (cred) return decryptSecret(cred.ciphertext);
      }
      return null;
    });
    if (!token) throw new BadRequestException("Conecta Meta CRM primero (token de Usuario del Sistema de la app CRM).");
    return token;
  }

  /** Estado de la integración: conexión, página(s), formularios, mapeo, dataset. */
  @Get()
  status() {
    const ctx = requirePermission("integrations:read");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const [conn, pages, forms, mapping, eventMapping] = await Promise.all([
        tx.metaCrmConnection.findUnique({ where: { organizationId: ctx.organizationId } }),
        tx.metaAsset.findMany({ where: { kind: "page" }, orderBy: { name: "asc" } }),
        tx.metaAsset.findMany({ where: { kind: "lead_form" }, orderBy: { name: "asc" } }),
        tx.metaFieldMapping.findFirst({ where: { formExternalId: null } }),
        tx.metaEventMapping.findUnique({ where: { organizationId: ctx.organizationId } }),
      ]);
      return {
        connection: conn
          ? { status: conn.status, mode: conn.mode, businessName: conn.businessName, scopes: (conn.appScopes as string[]) ?? [], lastError: conn.lastError }
          : null,
        pages: pages.map((p) => ({ externalId: p.externalId, name: p.name, enabled: p.enabled })),
        forms: forms.map((f) => ({ externalId: f.externalId, name: f.name, pageId: ((f.meta as Record<string, unknown>) ?? {}).pageId ?? null })),
        mappingActive: Boolean(mapping?.active),
        datasetReady: Boolean(eventMapping?.datasetId && eventMapping?.active !== false),
      };
    });
  }

  // ---------- OAuth "Conectar con Meta" (sin pegar tokens) ----------

  /** URL del diálogo de autorización de la app CRM (el tenant hace 1 clic). */
  /**
   * C1 — `purpose=messaging` pide SOLO los permisos de mensajería y vuelve a `return`.
   *
   * Un cliente de Conversia que quiere responder sus DM no tiene por qué autorizar sus
   * formularios de leads ni terminar en el panel de otra marca. `return` es una ruta
   * relativa FIRMADA dentro del `state` (ver meta-oauth-state.ts).
   */
  @Get("oauth/authorize")
  async oauthAuthorize(@Query("purpose") purpose?: string, @Query("return") retorno?: string) {
    const ctx = requirePermission("integrations:write");
    const env = getEnv();
    if (!env.META_CRM_APP_ID) {
      throw new BadRequestException("OAuth de Meta CRM no configurado en la plataforma (META_CRM_APP_ID). Usa el token manual mientras tanto.");
    }
    const proposito: PropositoOAuth = purpose === "messaging" ? "messaging" : "leads";
    // Una ruta que no pase la validación NO es un error que mostrarle al cliente: se vuelve
    // al destino de siempre. Lo que no puede pasar es que viaje tal cual.
    const rutaRetorno = rutaDeRetornoValida(retorno) ?? "";
    // Nonce de un solo uso ligado a ESTE navegador y a ESTE usuario (ver `oauth-nonce.ts`): solo
    // el panel que lo pidió lo recibe; en el `state` viaja su hash.
    const brand = await marcaDeLaOrg(this.prisma, ctx.organizationId);
    const nonce = nuevoNonce();
    const n = hashDelNonce(nonce);
    try {
      await noncesOAuth.guardar(n, { orgId: ctx.organizationId, userId: ctx.userId, brand });
    } catch {
      throw new ServiceUnavailableException("No pudimos iniciar la conexión con Meta. Reintenta en un momento.");
    }
    const params = new URLSearchParams({
      client_id: env.META_CRM_APP_ID,
      redirect_uri: `${env.API_URL}/public/oauth/meta-crm/callback`,
      state: firmarEstado({ orgId: ctx.organizationId, purpose: proposito, retorno: rutaRetorno, n, brand }, env.JWT_SECRET),
      response_type: "code",
    });
    // Con configuración de Login for Business, los scopes los define la config.
    const configId = proposito === "messaging" ? env.META_CRM_CONFIG_ID_MESSAGING || env.META_CRM_CONFIG_ID : env.META_CRM_CONFIG_ID;
    if (configId) params.set("config_id", configId);
    else if (proposito === "messaging") params.set("scope", MESSAGING_SCOPES.join(","));
    else params.set("scope", [...REQUIRED_SCOPES, ...RECOMMENDED_SCOPES, "pages_messaging", "instagram_basic", "instagram_manage_messages"].join(","));
    return { url: `https://www.facebook.com/${env.META_GRAPH_VERSION}/dialog/oauth?${params.toString()}`, purpose: proposito, nonce };
  }

  /**
   * Termina la conexión de «Conectar con Meta» (prelanzamiento, 12-dic-2026). Lo llama el panel al
   * volver de Meta, con la sesión del usuario y el nonce que solo ese navegador tiene. El código se
   * canjea ACÁ, no en el callback público: así una autorización que completó otra persona no puede
   * terminar guardada en esta organización. Nunca devuelve el error crudo de Meta: un resultado que
   * el panel traduce.
   */
  @Post("oauth/finish")
  async oauthFinish(@Body() body: unknown): Promise<{ resultado: "ok" | "permisos" | "error" | "invalid"; retorno: string | null }> {
    const ctx = requirePermission("integrations:write");
    const parsed = z
      .object({ code: z.string().trim().min(1).max(2000), state: z.string().trim().min(10).max(4000), nonce: z.string().trim().min(20).max(200) })
      .safeParse(body);
    if (!parsed.success) return { resultado: "invalid", retorno: null };
    const estado = verificarEstado(parsed.data.state, getEnv().JWT_SECRET);
    const retorno = estado?.retorno || null;
    if (!estado?.n) return { resultado: "invalid", retorno };
    // La clave se consume SOLO si el nonce calza con el `state`: un nonce cualquiera no puede gastar
    // la vuelta de otro. Una vez consumida, repetir la misma vuelta ya no sirve.
    const clave = hashDelNonce(parsed.data.nonce) === estado.n ? await noncesOAuth.tomar(estado.n) : null;
    const motivo = motivoDeRechazo({
      hashDelState: estado.n,
      nonce: parsed.data.nonce,
      clave,
      orgDelState: estado.orgId,
      orgDeLaSesion: ctx.organizationId,
      userDeLaSesion: ctx.userId,
    });
    if (motivo) {
      console.warn(`✖ OAuth Meta CRM rechazado (org ${ctx.organizationId}): ${motivo}`);
      return { resultado: "invalid", retorno };
    }
    const resultado = await completarOAuthMetaCrm(this.prisma, ctx.organizationId, parsed.data.code, estado.purpose);
    return { resultado, retorno };
  }

  /** Valida un token contra Graph SIN guardarlo (dry-run con scopes de leads). */
  @Post("token/validate")
  async validateToken(@Body() body: unknown) {
    requirePermission("integrations:write");
    const parsed = z.object({ accessToken: z.string().trim().min(20) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("accessToken requerido");
    try {
      const [me, perms] = await Promise.all([
        this.graph("me?fields=id,name", parsed.data.accessToken).catch(() => ({})),
        this.graph("me/permissions", parsed.data.accessToken),
      ]);
      const scopes: string[] = (perms.data ?? []).filter((p: any) => p.status === "granted").map((p: any) => String(p.permission));
      const missing = REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
      return {
        ok: missing.length === 0,
        name: me.name ?? null,
        metaUserId: me.id ? String(me.id) : null,
        scopes,
        missing,
        recommendedMissing: RECOMMENDED_SCOPES.filter((s) => !scopes.includes(s)),
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message, scopes: [], missing: REQUIRED_SCOPES };
    }
  }

  /** Guarda el token (cifrado) como conexión Meta CRM del tenant. */
  @Post("token/connect")
  async connectToken(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const parsed = z.object({ accessToken: z.string().trim().min(20) }).safeParse(body);
    if (!parsed.success) throw new BadRequestException("accessToken requerido");
    const check = await this.validateToken({ accessToken: parsed.data.accessToken });
    if (!check.ok && "missing" in check && check.missing.length) {
      throw new BadRequestException(
        `Al token le faltan permisos para el CRM: ${check.missing.join(", ")}. Genera el token bajo la app CRM con esos permisos.`,
      );
    }
    if (!check.ok) throw new BadRequestException(`Token inválido: ${(check as any).error ?? "no se pudo validar"}`);
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const credential = await tx.integrationCredential.create({
        data: { organizationId: ctx.organizationId, provider: "meta_crm", label: "Token Meta CRM (Lead Ads)", ciphertext: encryptSecret(parsed.data.accessToken) },
      });
      await tx.metaCrmConnection.upsert({
        where: { organizationId: ctx.organizationId },
        update: { status: "CONNECTED", mode: "MANUAL", businessName: check.name ?? "Cuenta Meta", appScopes: check.scopes, credentialId: credential.id, lastError: null, metaUserId: (check as { metaUserId?: string | null }).metaUserId ?? null, lastCheckedAt: new Date() },
        create: { organizationId: ctx.organizationId, status: "CONNECTED", mode: "MANUAL", businessName: check.name ?? "Cuenta Meta", appScopes: check.scopes, credentialId: credential.id, connectedById: ctx.userId, metaUserId: (check as { metaUserId?: string | null }).metaUserId ?? null, lastCheckedAt: new Date() },
      });
      await tx.integrationEvent.create({
        data: { organizationId: ctx.organizationId, provider: "meta_crm", type: "connection.token", status: "ok", message: `Meta CRM conectado (${check.scopes.length} permisos)` },
      });
      await tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "meta_crm.connect", entityType: "meta_crm_connection", after: { scopes: check.scopes.length } },
      });
      return { ok: true, scopes: check.scopes, recommendedMissing: check.recommendedMissing ?? [] };
    });
  }

  /** Desconecta el CRM (no toca la conexión Meta general ni los canales). */
  @Post("disconnect")
  disconnect() {
    const ctx = requirePermission("integrations:write");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const conn = await tx.metaCrmConnection.findUnique({ where: { organizationId: ctx.organizationId } });
      if (!conn) return { ok: true };
      if (conn.credentialId) await tx.integrationCredential.deleteMany({ where: { organizationId: ctx.organizationId, id: conn.credentialId } });
      await tx.metaCrmConnection.update({ where: { organizationId: ctx.organizationId }, data: { status: "DISCONNECTED", credentialId: null } });
      await tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "meta_crm.disconnect", entityType: "meta_crm_connection" },
      });
      return { ok: true };
    });
  }

  /** Páginas accesibles con el token CRM + si ya están conectadas. */
  @Get("pages")
  async pages() {
    const ctx = requirePermission("integrations:read");
    const token = await this.crmToken(ctx.organizationId);
    const json = await this.graph("me/accounts?fields=id,name&limit=100", token);
    // Foto vía la URL PÚBLICA estable de Graph (no caduca, a diferencia de las
    // URLs firmadas de scontent que expiran en semanas).
    const v = getEnv().META_GRAPH_VERSION;
    const pages: Array<{ id: string; name: string; pictureUrl: string | null }> = (json.data ?? []).map((p: any) => ({
      id: String(p.id),
      name: String(p.name ?? p.id),
      pictureUrl: `https://graph.facebook.com/${v}/${encodeURIComponent(String(p.id))}/picture?width=240&height=240`,
    }));
    const registered = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaAsset.findMany({ where: { kind: "page" }, select: { externalId: true } }),
    );
    const connectedIds = new Set(registered.map((r) => r.externalId));
    return { pages: pages.map((p) => ({ ...p, connected: connectedIds.has(p.id) })) };
  }

  /**
   * RECUPERACIÓN RETROACTIVA de leads: lista los leads históricos de los
   * formularios de las páginas conectadas (requiere `leads_retrieval` AVANZADO,
   * App Review aprobada) y los encola por el MISMO pipeline del webhook
   * (parseLeadgenChanges → processLeadgen). La ingesta es idempotente por
   * leadgen_id → los ya recibidos no se duplican; solo entran los que faltaban.
   */
  @Post("leads/backfill")
  async backfillLeads(@Body() body: unknown) {
    const ctx = requirePermission("integrations:write");
    const parsed = z.object({ days: z.coerce.number().int().min(1).max(365).default(90) }).safeParse(body ?? {});
    if (!parsed.success) throw new BadRequestException("days debe ser un entero entre 1 y 365");
    const input = parsed.data;
    const token = await this.crmToken(ctx.organizationId);
    const sinceSec = Math.floor(Date.now() / 1000) - input.days * 24 * 3600;

    const pages = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaAsset.findMany({ where: { kind: "page", enabled: true }, select: { externalId: true, name: true } }),
    );
    if (!pages.length) throw new BadRequestException("No hay páginas conectadas en Meta CRM.");
    // Token de PÁGINA (vía canónica para leer leads); cae al token de usuario si no está.
    const accounts = await this.graph("me/accounts?fields=id,access_token&limit=100", token).catch(() => ({ data: [] }));
    const pageTokens = new Map<string, string>(
      ((accounts.data ?? []) as Array<{ id: unknown; access_token?: unknown }>)
        .map((p) => [String(p.id), String(p.access_token ?? "")] as [string, string])
        .filter(([, t]) => Boolean(t)),
    );

    let forms = 0;
    let found = 0;
    const errors: string[] = [];
    for (const page of pages) {
      const pt = pageTokens.get(page.externalId) || token;
      const formsJson = await this.graph(`${encodeURIComponent(page.externalId)}/leadgen_forms?fields=id,name&limit=100`, pt).catch((e: Error) => {
        errors.push(`Página ${page.name ?? page.externalId}: ${e.message}`);
        return { data: [] };
      });
      for (const form of (formsJson.data ?? []) as Array<{ id: unknown }>) {
        forms++;
        const formId = String(form.id);
        let after: string | null = null;
        // Páginas de 100, más recientes primero; corta al pasar la ventana pedida.
        for (let i = 0; i < 50; i++) {
          // Tipos EXPLÍCITOS: sin ellos, tsc acusa TS7022 (inferencia circular
          // path→after→json→path a través del bucle) con noImplicitAny.
          const path: string = `${encodeURIComponent(formId)}/leads?fields=id,created_time&limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`;
          const json: any = await this.graph(path, pt).catch((e: Error) => {
            errors.push(`Formulario ${formId}: ${e.message}`);
            return null;
          });
          if (!json) break;
          const rows = (json.data ?? []) as Array<{ id: unknown; created_time?: string }>;
          let anyInWindow = false;
          for (const lead of rows) {
            const createdSec = lead.created_time ? Math.floor(Date.parse(lead.created_time) / 1000) : sinceSec;
            if (Number.isFinite(createdSec) && createdSec < sinceSec) continue;
            anyInWindow = true;
            found++;
            // MISMA forma que el webhook real → pipeline intacto (ruteo por asset,
            // dedupe, mapeo, CRM, workflows, CAPI). Sin organization_hint: el
            // tenant se resuelve por el asset del formulario/página registrado.
            await this.queues.inbound.add(
              "inbound",
              {
                raw: {
                  object: "page",
                  entry: [{ id: page.externalId, changes: [{ field: "leadgen", value: { page_id: page.externalId, form_id: formId, leadgen_id: String(lead.id), created_time: createdSec } }] }],
                },
                receivedAt: new Date().toISOString(),
              },
              { removeOnComplete: 1000, removeOnFail: 5000 },
            );
          }
          after = json.paging?.cursors?.after ?? null;
          if (!after || !json.paging?.next) break;
          if (rows.length > 0 && !anyInWindow) break; // toda la página quedó fuera de la ventana
        }
      }
    }

    await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.integrationEvent.create({
        data: {
          organizationId: ctx.organizationId,
          provider: "lead_ads",
          type: "lead.backfill",
          message: `Recuperación retroactiva (${input.days} días): ${found} leads encolados de ${forms} formularios${errors.length ? ` · ${errors.length} errores` : ""}`,
          payload: { days: input.days, found, forms, errors } as object,
        },
      }),
    );
    return { ok: true, pages: pages.length, forms, queued: found, errors, note: "Los leads ya ingresados no se duplican (dedupe por leadgen_id); en unos minutos aparecerán en el CRM los que faltaban." };
  }

  /**
   * Conecta una página para Lead Ads con el token CRM: registra página +
   * formularios como activos (ruteo del webhook) y suscribe la app CRM a la
   * página (`subscribed_apps` con leadgen, token de página derivado).
   */
  /**
   * C1 — `purpose: "messaging"` conecta la página SOLO para responder mensajes.
   *
   * No importa formularios de leads (un barbero que quiere contestar sus DM no tiene nada
   * que ver con Lead Ads) y deja el canal YA atendido por el asistente publicado: un canal
   * sin agente recibe mensajes y no contesta, que es la peor versión de "conectado".
   */
  @Post("pages/:pageId/connect")
  async connectPage(@Param("pageId") pageId: string, @Body() body?: unknown) {
    const ctx = requirePermission("integrations:write");
    const soloMensajeria = z.object({ purpose: z.enum(["messaging", "leads"]).optional() }).safeParse(body ?? {}).data?.purpose === "messaging";
    const token = await this.crmToken(ctx.organizationId);
    const page = await this.graph(`${encodeURIComponent(pageId)}?fields=id,name,access_token,instagram_business_account`, token);
    // Quién autorizó: va en el `config` de los canales IG/Messenger para que `deauthorize` los
    // encuentre (sin esto, desautorizar la app en Meta no apagaba Instagram ni Messenger).
    const yo = await this.graph("me?fields=id", token).catch(() => null);
    const metaUserId: string | null = yo?.id ? String(yo.id) : null;
    // URL pública ESTABLE de la foto de página (no caduca como las firmadas de scontent)
    const pagePictureUrl = `https://graph.facebook.com/${getEnv().META_GRAPH_VERSION}/${encodeURIComponent(String(page.id))}/picture?width=240&height=240`;
    const pageToken: string | undefined = page.access_token;
    if (!pageToken) {
      throw new BadRequestException(
        "El token no da acceso de administración a esa página. Asigna la página al Usuario del Sistema (o autoriza la página al conectar) y reintenta.",
      );
    }
    // Una página (o su Instagram) no puede quedar en DOS organizaciones: se mira ANTES de suscribir
    // y de cualquier upsert, con el cliente admin (ver `propiedad-pagina.ts`).
    const igDeLaPagina: string | null = page.instagram_business_account?.id ? String(page.instagram_business_account.id) : null;
    const ajeno = await duenoAjenoDeLaPagina(this.prisma, ctx.organizationId, String(page.id), igDeLaPagina);
    if (ajeno) {
      await registrarConflicto(this.prisma, ctx.organizationId, ajeno);
      throw new ConflictException(MENSAJE_PAGINA_TOMADA);
    }
    // leadgen (CRM de leads) + messages (omnicanal Messenger/IG). Si el token
    // aún no trae pages_messaging, Meta ignora esos campos sin romper leadgen.
    const campos = soloMensajeria ? "messages,messaging_postbacks" : "leadgen,messages,messaging_postbacks";
    const sub = await this.graph(`${encodeURIComponent(pageId)}/subscribed_apps?subscribed_fields=${campos}`, pageToken, {
      method: "POST",
    }).catch(() => this.graph(`${encodeURIComponent(pageId)}/subscribed_apps?subscribed_fields=${soloMensajeria ? "messages" : "leadgen"}`, pageToken, { method: "POST" }));
    const igId: string | null = page.instagram_business_account?.id ? String(page.instagram_business_account.id) : null;
    // El canal IG se nombra por su @usuario real (no por la página): la cuenta
    // que ve el cliente es @usuario, y así aparece en Canales y en la bandeja.
    let igUsername: string | null = null;
    let igPictureUrl: string | null = null;
    if (igId) {
      const ig = await this.graph(`${encodeURIComponent(igId)}?fields=username,profile_picture_url`, pageToken).catch(() => null);
      igUsername = ig?.username ? String(ig.username) : null;
      igPictureUrl = ig?.profile_picture_url ? String(ig.profile_picture_url) : null;
    }
    // Mensajería: ni se le pregunta a Meta por los formularios del cliente.
    const formsJson = soloMensajeria
      ? { data: [] }
      : await this.graph(`${encodeURIComponent(pageId)}/leadgen_forms?fields=id,name,status&limit=100`, pageToken).catch(() => ({ data: [] }));
    const forms: Array<{ id: string; name: string; status: string }> = (formsJson.data ?? []).map((f: any) => ({
      id: String(f.id),
      name: String(f.name ?? f.id),
      status: String(f.status ?? ""),
    }));

    const guardar = () => this.prisma.withTenant(ctx.organizationId, async (tx) => {
      // Dos conexiones de la misma página a la vez se turnan: sin esto, cada una miraba si el canal
      // existía, ninguna lo veía y quedaban canales de Messenger/Instagram duplicados.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`meta-page:${String(page.id)}`}, 0))`;
      const conn = await tx.metaCrmConnection.findUnique({ where: { organizationId: ctx.organizationId } });
      if (!conn) throw new BadRequestException("Conecta Meta CRM primero.");
      // Los meta_assets exigen una conexión Meta general; si el tenant no la
      // tiene (solo usa el CRM), se crea una fila mínima para colgar los activos.
      let general = await tx.metaBusinessConnection.findUnique({ where: { organizationId: ctx.organizationId } });
      if (!general) {
        general = await tx.metaBusinessConnection.create({
          data: { organizationId: ctx.organizationId, status: "CONNECTED", mode: "MANUAL", businessName: conn.businessName ?? "Meta CRM", connectedById: ctx.userId },
        });
      }
      await tx.metaAsset.upsert({
        where: { organizationId_kind_externalId: { organizationId: ctx.organizationId, kind: "page", externalId: String(page.id) } },
        update: { name: page.name ?? pageId, enabled: true },
        create: { organizationId: ctx.organizationId, connectionId: general.id, kind: "page", externalId: String(page.id), name: page.name ?? pageId, enabled: true },
      });
      for (const f of forms) {
        await tx.metaAsset.upsert({
          where: { organizationId_kind_externalId: { organizationId: ctx.organizationId, kind: "lead_form", externalId: f.id } },
          update: { name: f.name, meta: { pageId: String(page.id) } },
          create: { organizationId: ctx.organizationId, connectionId: general.id, kind: "lead_form", externalId: f.id, name: f.name, meta: { pageId: String(page.id) } },
        });
      }
      // Cuenta de Instagram vinculada a la página → rutea los DMs de IG al tenant
      if (igId) {
        const igAssetName = igUsername ? `@${igUsername}` : `IG de ${page.name ?? pageId}`;
        // `meta.pageId`: los DMs de Instagram se responden por la PÁGINA. Sin esto, el worker que
        // recreaba el canal no tenía de dónde sacarla y ponía el id de la cuenta IG en su lugar.
        await tx.metaAsset.upsert({
          where: { organizationId_kind_externalId: { organizationId: ctx.organizationId, kind: "instagram", externalId: igId } },
          update: { name: igAssetName, enabled: true, meta: { pageId: String(page.id) } },
          create: { organizationId: ctx.organizationId, connectionId: general.id, kind: "instagram", externalId: igId, name: igAssetName, enabled: true, meta: { pageId: String(page.id) } },
        });
      }
      // Canales visibles en Canales desde ya (no esperar el primer DM)
      const chans = await tx.channelConnection.findMany({ where: { type: { in: ["MESSENGER", "INSTAGRAM"] as any } } });
      const findChan = (t: string) => chans.find((c) => c.type === (t as any) && String((c.config as any)?.pageId ?? "") === String(page.id));
      const existingMsgr = findChan("MESSENGER");
      if (!existingMsgr) {
        await tx.channelConnection.create({
          data: {
            organizationId: ctx.organizationId,
            type: "MESSENGER" as any,
            name: `Messenger · ${page.name ?? pageId}`,
            status: "active",
            config: { pageId: String(page.id), ...(pagePictureUrl ? { pictureUrl: pagePictureUrl } : {}), ...(metaUserId ? { metaUserId } : {}) } as object,
          },
        });
      } else if (
        (pagePictureUrl && (existingMsgr.config as any)?.pictureUrl !== pagePictureUrl) ||
        (metaUserId && (existingMsgr.config as any)?.metaUserId !== metaUserId)
      ) {
        // Re-conectar refresca la foto de perfil de la página (pages_read_engagement) y quién la autorizó
        await tx.channelConnection.update({
          where: { id: existingMsgr.id },
          data: { config: { ...((existingMsgr.config as any) ?? {}), ...(pagePictureUrl ? { pictureUrl: pagePictureUrl } : {}), ...(metaUserId ? { metaUserId } : {}) } as object },
        });
      }
      if (igId) {
        const igChanName = igUsername ? `Instagram · @${igUsername}` : `Instagram · ${page.name ?? pageId}`;
        const existingIg = findChan("INSTAGRAM");
        if (!existingIg) {
          await tx.channelConnection.create({
            data: {
              organizationId: ctx.organizationId,
              type: "INSTAGRAM" as any,
              name: igChanName,
              status: "active",
              config: { pageId: String(page.id), igId, ...(igPictureUrl ? { pictureUrl: igPictureUrl } : {}), ...(metaUserId ? { metaUserId } : {}) } as object,
            },
          });
        } else if (
          existingIg.name !== igChanName ||
          String((existingIg.config as any)?.igId ?? "") !== igId ||
          (igPictureUrl && (existingIg.config as any)?.pictureUrl !== igPictureUrl) ||
          (metaUserId && (existingIg.config as any)?.metaUserId !== metaUserId)
        ) {
          // Re-conectar corrige nombre, igId, foto de perfil y quién la autorizó
          await tx.channelConnection.update({
            where: { id: existingIg.id },
            data: { name: igChanName, config: { ...((existingIg.config as any) ?? {}), pageId: String(page.id), igId, ...(igPictureUrl ? { pictureUrl: igPictureUrl } : {}), ...(metaUserId ? { metaUserId } : {}) } as object },
          });
        }
      }
      await tx.integrationEvent.create({
        data: {
          organizationId: ctx.organizationId,
          provider: "meta_crm",
          type: "page.connected",
          status: "ok",
          message: soloMensajeria
            ? `Página «${page.name ?? pageId}» conectada para mensajería: app suscrita (messages)`
            : `Página «${page.name ?? pageId}» conectada al CRM: app suscrita (leadgen) + ${forms.length} formulario(s)`,
          payload: { pageId: String(page.id), forms: forms.length, subscribed: Boolean(sub?.success ?? true) } as object,
        },
      });
      await tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "meta_crm.page_connect", entityType: "meta_asset", entityId: String(page.id), after: { forms: forms.length } },
      });
    });
    try {
      await guardar();
    } catch (e) {
      if (!esChoqueDeUnicidad(e)) throw e;
      // Chocó con el índice único: o otra organización la conectó en este mismo instante (409), o
      // fueron dos conexiones de ESTA misma organización a la vez, y la segunda vuelta encuentra las
      // filas ya creadas y las actualiza (idempotente).
      const ganador = await duenoAjenoDeLaPagina(this.prisma, ctx.organizationId, String(page.id), igDeLaPagina);
      if (ganador) {
        await registrarConflicto(this.prisma, ctx.organizationId, ganador);
        throw new ConflictException(MENSAJE_PAGINA_TOMADA);
      }
      await guardar();
    }
    // C1 — que el canal nazca ATENDIDO. Fuera de la transacción y fail-soft: si no hay
    // agente publicado, el canal queda conectado igual y la pantalla ofrece asignarlo.
    const asignacion = await assignPublishedAgentToChannelsSafe(this.prisma, ctx.organizationId, { actorId: ctx.userId });
    return {
      ok: true,
      page: { id: String(page.id), name: page.name ?? pageId },
      forms,
      purpose: soloMensajeria ? "messaging" : "leads",
      agentesAsignados: asignacion?.assigned ?? 0,
    };
  }

  /**
   * Diagnóstico de mensajería de una página (estilo "Probar conexión" de
   * WhatsApp): consulta a Graph CADA eslabón y devuelve qué está bien y qué
   * falta, con el arreglo sugerido — sin adivinar por qué no llegan los DMs.
   */
  @Get("pages/:pageId/diagnose")
  async diagnosePage(@Param("pageId") pageId: string) {
    const ctx = requirePermission("integrations:read");
    const env = getEnv();
    const checks: Array<{ key: string; label: string; ok: boolean; detail: string; fix?: string }> = [];
    const push = (key: string, label: string, ok: boolean, detail: string, fix?: string) => checks.push({ key, label, ok, detail, fix });

    // 1. Conexión + scopes de mensajería
    let token: string | null = null;
    try {
      token = await this.crmToken(ctx.organizationId);
    } catch {
      push("token", "Conexión Meta CRM", false, "Sin token de la conexión CRM", "Conecta con Meta (o token manual) en esta página");
      return { checks };
    }
    // 0. ¿A qué APP pertenece el token? Crítico para App Review: las llamadas
    // de prueba solo activan los botones de acceso avanzado de la app EMISORA.
    // Un token de Usuario del Sistema generado bajo la app de WhatsApp haría
    // que todo el diagnóstico cuente para la app equivocada.
    try {
      const app = await this.graph(`app?fields=id,name`, token);
      const expected = env.META_CRM_APP_ID ?? null;
      const okApp = !expected || String(app.id) === String(expected);
      push(
        "token_app",
        "App emisora del token",
        okApp,
        `Token emitido por «${app.name ?? "?"}» (${app.id})${expected ? ` · esperada: ${expected}` : ""}`,
        okApp ? undefined : "El token NO es de la app TuBot CRM: reconecta con «Conectar con Meta» (OAuth) o genera el token de Usuario del Sistema seleccionando la app TuBot CRM — si no, las llamadas de prueba de App Review cuentan para otra app",
      );
    } catch {
      push("token_app", "App emisora del token", false, "No se pudo consultar /app con el token", "Reconecta la integración");
    }

    const conn = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaCrmConnection.findUnique({ where: { organizationId: ctx.organizationId } }),
    );
    const scopes: string[] = Array.isArray(conn?.appScopes) ? (conn!.appScopes as string[]) : [];
    const needMsg = ["pages_messaging", "instagram_basic", "instagram_manage_messages"].filter((s) => !scopes.includes(s));
    push(
      "scopes",
      "Permisos de mensajería en el token",
      needMsg.length === 0,
      needMsg.length ? `Faltan: ${needMsg.join(", ")}` : `${scopes.length} permisos, mensajería incluida`,
      needMsg.length ? "Vuelve a Conectar con Meta y acepta TODOS los permisos" : undefined,
    );

    // 2. Token de página + vínculo IG
    let pageToken: string | null = null;
    let igId: string | null = null;
    try {
      const page = await this.graph(`${encodeURIComponent(pageId)}?fields=id,name,access_token,instagram_business_account`, token);
      pageToken = page.access_token ?? null;
      igId = page.instagram_business_account?.id ? String(page.instagram_business_account.id) : null;
      push("page_token", "Acceso de administración a la página", Boolean(pageToken), pageToken ? `Página «${page.name}» accesible` : "El token no devuelve access_token de la página", pageToken ? undefined : "Autoriza la página al Conectar con Meta (o asígnala al Usuario del Sistema)");
      push("ig_link", "Instagram vinculado a la página", Boolean(igId), igId ? `Cuenta IG ${igId} vinculada` : "La página no tiene cuenta de Instagram vinculada", igId ? undefined : "Vincula la cuenta IG a la página en Meta Business (Cuentas → Instagram)");
    } catch (err) {
      push("page_token", "Acceso de administración a la página", false, (err as Error).message, "Revisa que la página esté autorizada en la conexión");
    }

    // 3. Suscripción de la app a la página (EL eslabón que entrega los webhooks)
    if (pageToken) {
      try {
        const subs = await this.graph(`${encodeURIComponent(pageId)}/subscribed_apps`, pageToken);
        const mine = (subs.data ?? []).find((a: any) => String(a.id) === env.META_CRM_APP_ID);
        const fields: string[] = mine?.subscribed_fields ?? [];
        push(
          "subscribed",
          "App suscrita a la página",
          Boolean(mine),
          mine ? `Suscrita con campos: ${fields.join(", ") || "(ninguno)"}` : "La app CRM NO está suscrita a esta página",
          mine ? undefined : "Aprieta «Conectar» sobre la página en esta pantalla",
        );
        if (mine) {
          const missing = ["leadgen", "messages"].filter((f) => !fields.includes(f));
          push(
            "fields",
            "Campos leadgen + messages suscritos",
            missing.length === 0,
            missing.length ? `Faltan campos: ${missing.join(", ")}` : "leadgen y messages activos",
            missing.length ? "Re-conecta la página (el token debe traer pages_messaging para suscribir messages)" : undefined,
          );
        }
      } catch (err) {
        push("subscribed", "App suscrita a la página", false, (err as Error).message);
      }
    }

    // 4. Ruteo interno: assets registrados (webhook → tenant)
    const assets = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.metaAsset.findMany({ where: { OR: [{ kind: "page", externalId: pageId }, ...(igId ? [{ kind: "instagram", externalId: igId }] : [])] } }),
    );
    push("route_page", "Ruteo de la página al tenant", assets.some((a) => a.kind === "page"), assets.some((a) => a.kind === "page") ? "Página registrada" : "Página sin registrar en la plataforma", assets.some((a) => a.kind === "page") ? undefined : "Aprieta «Conectar» sobre la página");
    if (igId) {
      const igOk = assets.some((a) => a.kind === "instagram");
      push("route_ig", "Ruteo de Instagram al tenant", igOk, igOk ? "Cuenta IG registrada" : "Cuenta IG sin registrar", igOk ? undefined : "Re-conecta la página (registra el IG automáticamente)");
    }

    // 5. Ejercicio REAL de cada permiso (además de diagnosticar, estas llamadas
    // cuentan para Meta como "uso de la API" — requisito para poder solicitar
    // acceso avanzado en la App Review).
    if (pageToken) {
      try {
        const conv = await this.graph("me/conversations?limit=1", pageToken);
        push("pages_messaging", "Bandeja de Messenger accesible (pages_messaging)", true, `${(conv.data ?? []).length ? "Conversaciones visibles" : "Sin conversaciones aún (OK)"}`);
      } catch (err) {
        push("pages_messaging", "Bandeja de Messenger accesible (pages_messaging)", false, (err as Error).message);
      }
      try {
        const forms = await this.graph("me/leadgen_forms?limit=1", pageToken);
        push("pages_manage_ads", "Formularios de Lead Ads accesibles (pages_manage_ads)", true, `${(forms.data ?? []).length ? "Formularios visibles" : "Sin formularios (OK)"}`);
      } catch (err) {
        push("pages_manage_ads", "Formularios de Lead Ads accesibles (pages_manage_ads)", false, (err as Error).message);
      }
      if (igId) {
        try {
          const ig = await this.graph(`${igId}?fields=username`, pageToken);
          push("instagram_basic", "Perfil de Instagram accesible (instagram_basic)", true, `@${ig.username ?? igId}`);
        } catch (err) {
          push("instagram_basic", "Perfil de Instagram accesible (instagram_basic)", false, (err as Error).message);
        }
        try {
          const media = await this.graph(`${igId}/media?limit=1`, pageToken);
          const mediaId = media.data?.[0]?.id;
          if (mediaId) {
            const comments = await this.graph(`${mediaId}/comments?limit=1`, pageToken);
            push("instagram_manage_comments", "Comentarios de IG accesibles (instagram_manage_comments)", true, `${(comments.data ?? []).length ? "Comentarios visibles" : "Sin comentarios (OK)"}`);
          } else {
            push("instagram_manage_comments", "Comentarios de IG accesibles (instagram_manage_comments)", true, "La cuenta no tiene publicaciones aún (no se pudo ejercitar)");
          }
        } catch (err) {
          push("instagram_manage_comments", "Comentarios de IG accesibles (instagram_manage_comments)", false, (err as Error).message);
        }
      }
    }

    // 6. Recordatorio no-verificable por API
    push(
      "ig_toggle",
      "Acceso a mensajes en la app de Instagram (manual)",
      true,
      "Meta no expone este ajuste por API: en la app de IG (cuenta profesional) → Configuración → Mensajes → Herramientas conectadas → «Permitir acceso a los mensajes». Suele venir activado.",
    );

    return { checks };
  }
}

/**
 * Callback PÚBLICO del OAuth de Meta CRM (fuera del prefijo del controller de
 * arriba para caer bajo /public, exento de JWT — el state firmado es la auth).
 */
@Controller("public/oauth/meta-crm")
export class MetaCrmOauthCallbackController {
  /**
   * Vuelta de Meta. NO canjea el código: verifica el `state` y manda al cliente a SU panel, que
   * termina la conexión con su sesión y el nonce que solo ese navegador tiene (`POST oauth/finish`).
   * Así, la vuelta de una autorización que completó otra persona no llega a ninguna parte.
   *
   * Vuelve SIEMPRE al panel de la marca. Con un `state` vencido o manipulado no hay organización en
   * la que confiar: se usa la marca que diga el `state` sin verificar —solo elige entre NUESTROS
   * paneles— y, si no dice, Conversia, que es la marca con autoservicio. Antes caía a `WEB_URL`, el
   * panel de TuBot, también para un cliente de Conversia.
   */
  @Get("callback")
  async callback(@Query("code") code: string | undefined, @Query("state") state: string | undefined, @Res() res: Response) {
    const env = getEnv();
    const estado = verificarEstado(state ?? "", env.JWT_SECRET);
    const marca = estado?.brand ?? marcaSinVerificar(state ?? "") ?? "conversia";
    const web = brandOf({ brand: marca }).webUrl.replace(/\/+$/, "");
    const volver = (resultado: "denied" | "invalid") => {
      // El panel de TuBot lee `?oauth=` en su pantalla de siempre; Conversia, `?meta=` en la ruta firmada.
      if (marca === "tubot" && !estado?.retorno) return res.redirect(`${web}/integrations/meta-crm?oauth=${resultado}`);
      return res.redirect(urlDeVuelta(web, estado?.retorno || (marca === "conversia" ? "/canales" : "/integrations/meta-crm"), resultado));
    };
    // Sin nonce no hay cómo ligar la vuelta al navegador que la pidió. Un `state` firmado antes del
    // deploy del 12-dic-2026 no lo trae, pero vale 10 minutos: pasado ese plazo ya no queda ninguno
    // vivo, así que se rechaza sin más.
    if (!estado || !estado.n) return volver("invalid");
    if (!code) {
      await noncesOAuth.tomar(estado.n); // canceló en Meta: la vuelta ya no sirve
      return volver("denied");
    }
    return res.redirect(`${web}/oauth/meta?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state ?? "")}`);
  }
}

/**
 * La marca de una organización no cambia: se cachea en el proceso. `authorize` la consultaba en cada
 * pedido con el cliente admin (pool de 3 conexiones) y bajo carga era lo que más tardaba.
 */
const marcas = new Map<string, string>();
async function marcaDeLaOrg(prisma: PrismaService, orgId: string): Promise<string> {
  const guardada = marcas.get(orgId);
  if (guardada) return guardada;
  const org = await prisma.admin.organization.findUnique({ where: { id: orgId }, select: { brand: true } });
  const marca = brandOf(org).key;
  if (marcas.size > 5000) marcas.clear();
  marcas.set(orgId, marca);
  return marca;
}

/**
 * Canje del código, token de larga duración, permisos y guardado de la conexión. Se llama SOLO
 * desde `oauthFinish`, ya verificado el nonce.
 */
async function completarOAuthMetaCrm(prisma: PrismaService, orgId: string, code: string, purpose: PropositoOAuth): Promise<"ok" | "permisos" | "error"> {
  const env = getEnv();
  const v = env.META_GRAPH_VERSION;
  const graph = async (path: string, token: string): Promise<any> => {
    const res = await fetchGraphWithProof(`https://graph.facebook.com/${v}/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`, token);
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.error?.message ?? `Graph ${res.status}`);
    return json;
  };
  try {
    const redirectUri = `${env.API_URL}/public/oauth/meta-crm/callback`;
    const tokenRes = await fetch(
      graphUrl(`https://graph.facebook.com/${v}/oauth/access_token?client_id=${env.META_CRM_APP_ID}&client_secret=${encodeURIComponent(env.META_CRM_APP_SECRET)}&redirect_uri=${encodeURIComponent(redirectUri)}&code=${encodeURIComponent(code)}`),
    );
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) throw new Error(tokenJson?.error?.message ?? "sin access_token");
    // Token de larga duración (los tokens de integración de negocio duran 60 d o no expiran).
    // OBLIGATORIO (prelanzamiento 12-dic-2026): antes, si el canje fallaba, se guardaba EN SILENCIO
    // el token corto de 1-2 h y la conexión quedaba «CONNECTED» hasta que cada respuesta del bot
    // empezaba a fallar. Ahora un canje fallido es una conexión fallida, con el error de Meta anotado.
    const longRes = await fetch(
      graphUrl(`https://graph.facebook.com/${v}/oauth/access_token?grant_type=fb_exchange_token&client_id=${env.META_CRM_APP_ID}&client_secret=${encodeURIComponent(env.META_CRM_APP_SECRET)}&fb_exchange_token=${encodeURIComponent(tokenJson.access_token)}`),
    );
    const longJson: any = await longRes.json().catch(() => ({}));
    if (!longRes.ok || !longJson.access_token) {
      const detalle = String(longJson?.error?.message ?? `Graph ${longRes.status}`).slice(0, 300);
      await prisma
        .withTenant(orgId, (tx) =>
          tx.integrationEvent.create({
            data: { organizationId: orgId, provider: "meta_crm", type: "connection.oauth_long_token_failed", status: "error", message: `Meta no entregó el token de larga duración: ${detalle}`, payload: { error: detalle } as object },
          }),
        )
        .catch(() => undefined);
      return "error";
    }
    const accessToken: string = longJson.access_token;
    // `expires_in` en segundos; sin él (tokens de negocio) no vence.
    const expiresIn = Number(longJson.expires_in);
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null;

    const [me, perms] = await Promise.all([graph("me?fields=id,name", accessToken).catch(() => ({})), graph("me/permissions", accessToken).catch(() => ({ data: [] }))]);
    const metaUserId: string | null = me.id ? String(me.id) : null;
    const scopes: string[] = (perms.data ?? []).filter((p: any) => p.status === "granted").map((p: any) => String(p.permission));
    // Lo exigido depende de PARA QUÉ se conectó: pedirle `leads_retrieval` a quien solo
    // quiere responder sus DM lo dejaría afuera por un permiso que no necesita.
    const exigidos = purpose === "messaging" ? MESSAGING_REQUIRED : REQUIRED_SCOPES;
    if (exigidos.some((s) => !scopes.includes(s))) return "permisos";

    await prisma.withTenant(orgId, async (tx) => {
      const credential = await tx.integrationCredential.create({
        data: { organizationId: orgId, provider: "meta_crm", label: "OAuth Meta CRM (Conectar con Meta)", ciphertext: encryptSecret(accessToken) },
      });
      await tx.metaCrmConnection.upsert({
        where: { organizationId: orgId },
        update: { status: "CONNECTED", mode: "OAUTH", businessName: me.name ?? "Cuenta Meta", appScopes: scopes, credentialId: credential.id, lastError: null, expiresAt, metaUserId, lastCheckedAt: new Date() },
        create: { organizationId: orgId, status: "CONNECTED", mode: "OAUTH", businessName: me.name ?? "Cuenta Meta", appScopes: scopes, credentialId: credential.id, expiresAt, metaUserId, lastCheckedAt: new Date() },
      });
      await tx.integrationEvent.create({
        data: { organizationId: orgId, provider: "meta_crm", type: "connection.oauth", status: "ok", message: `Meta CRM conectado con OAuth (${scopes.length} permisos)` },
      });
    });
    return "ok";
  } catch (err) {
    console.error("✖ OAuth Meta CRM:", (err as Error).message);
    return "error";
  }
}
