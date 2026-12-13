import { fetchGraphWithProof, getEnv } from "@conversia/config";
import { mapMessagingAttachmentType } from "./message-type";
import { getAdminPrisma, raiseException, withTenant } from "@conversia/database";
import type { MessagingEvent } from "./messaging-events";
import { emitPlatformEvent } from "./platform-events";
import { notifyHumanAttendedMessage } from "./notifications/human-message";
import { cancelTimersOnReply, dispatchEvent, handlePendingObjective } from "./workflow-runtime";
import { runAgentTurn } from "./agent-turn";
import { pageToken } from "./messaging-send";
import { estadoAlRecibir } from "./canal-atiende";

// Ingesta de Messenger / Instagram Direct: mismo pipeline que WhatsApp
// (identidad → conversación → mensaje idempotente → triggers → turno del
// agente). El tenant se resuelve por el asset de página/IG registrado al
// conectar la página en Meta CRM (docs/OMNICHANNEL.md).

// Ventana para reabrir una conversación cerrada al volver a escribir el contacto (evita hilos
// duplicados en la bandeja). Igual criterio que el ingreso de WhatsApp (ver inbound.ts).
const CONVERSATION_REOPEN_WINDOW_DAYS = 45;

export interface ActivoDeMensajeria {
  id: string;
  organizationId: string;
  name: string | null;
  meta: unknown;
}

/**
 * Entre varios activos habilitados con el mismo id, cuál manda. PURA.
 *
 * Desde la etapa 2 el índice único `meta_assets_pagina_unica` no deja que haya dos, pero si por
 * cualquier motivo los hubiera (una fila escrita a mano, el índice borrado), NO se elige al azar
 * —antes `findFirst` sin orden mandaba los DMs a la organización que la base devolviera primero—:
 * gana el más reciente y el caller levanta la excepción crítica.
 */
export function elegirActivo<T extends { createdAt: Date }>(activos: T[]): { activo: T | null; duplicado: boolean } {
  if (activos.length === 0) return { activo: null, duplicado: false };
  const orden = [...activos].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return { activo: orden[0]!, duplicado: activos.length > 1 };
}

/** Dos activos habilitados con el mismo id: excepción crítica y rastro de cuál se usó. Best-effort. */
async function avisarActivoDuplicado(e: MessagingEvent, usado: ActivoDeMensajeria, total: number): Promise<void> {
  await raiseException(getAdminPrisma(), {
    organizationId: usado.organizationId,
    type: "activo_meta_duplicado",
    severity: "critical",
    title: `La ${e.platform === "messenger" ? "página" : "cuenta de Instagram"} ${e.channelExternalId} está habilitada en ${total} organizaciones`,
    detail: `Los mensajes se están enviando a la organización con la conexión más reciente (activo ${usado.id}). Hay que dejarla habilitada en una sola.`,
    dedupeKey: `${e.platform}:${e.channelExternalId}`,
  }).catch(() => undefined);
  await withTenant(usado.organizationId, (tx) =>
    tx.integrationEvent.create({
      data: {
        organizationId: usado.organizationId,
        provider: "meta_crm",
        type: "message.duplicate_asset",
        status: "warning",
        message: `Mensaje enrutado a esta organización entre ${total} con el mismo activo (se usó el más reciente).`,
        payload: { metaAssetId: usado.id, externalId: e.channelExternalId, externalMessageId: e.externalId } as object,
      },
    }),
  ).catch(() => undefined);
}

/**
 * El tenant de un DM sale del activo de Meta HABILITADO (prelanzamiento, 12-dic-2026): al
 * desconectar Instagram o Messenger el activo queda `enabled = false`, y un DM para él se
 * descarta en vez de reabrir la conversación (y, antes, recrear un canal roto).
 */
async function resolveMessagingTenant(e: MessagingEvent): Promise<ActivoDeMensajeria | null> {
  const prisma = getAdminPrisma();
  const buscar = async (kind: string) => {
    const filas = await prisma.metaAsset.findMany({
      where: { kind, externalId: e.channelExternalId, enabled: true },
      select: { id: true, organizationId: true, name: true, meta: true, createdAt: true },
    });
    const { activo, duplicado } = elegirActivo(filas);
    if (activo && duplicado) await avisarActivoDuplicado(e, activo, filas.length);
    return activo;
  };
  const asset = await buscar(e.platform === "messenger" ? "page" : "instagram");
  if (asset) return asset;
  // Fallback IG: si la cuenta IG no está registrada aún, intenta por página.
  if (e.platform === "instagram") return buscar("page");
  return null;
}

/**
 * Config y nombre de un canal IG/Messenger que hay que crear porque llegó un DM para un activo
 * habilitado sin canal (pasa poco: `connectPage` crea los canales). PURA.
 *
 * Messenger se responde por su página (`pageId` = el id del activo). Instagram TAMBIÉN se responde
 * por la página vinculada, que va en `meta.pageId` del activo: antes se ponía el id de la cuenta IG
 * como `pageId` y cada respuesta fallaba («Sin acceso de administración a la página»). Si el activo
 * no sabe su página (conectado antes de guardarla), el canal nace en `error`: nadie responde con
 * una config rota y la pantalla ofrece reconectar.
 */
export function canalParaActivo(e: Pick<MessagingEvent, "platform" | "channelExternalId">, activo: Pick<ActivoDeMensajeria, "name" | "meta">) {
  if (e.platform === "messenger") {
    return { name: `Messenger · ${activo.name ?? `página ${e.channelExternalId}`}`, status: "active", config: { pageId: e.channelExternalId } };
  }
  const pageId = (activo.meta as Record<string, unknown> | null)?.pageId;
  const nombre = activo.name ?? e.channelExternalId;
  return typeof pageId === "string" && pageId
    ? { name: `Instagram · ${nombre}`, status: "active", config: { igId: e.channelExternalId, pageId } }
    : { name: `Instagram · ${nombre}`, status: "error", config: { igId: e.channelExternalId } };
}

/**
 * Nombre del remitente vía Graph con token de PÁGINA (Messenger: first/last
 * name; Instagram: name/username). Best-effort: si Graph lo niega (permiso
 * pendiente de App Review, IG sin página vinculada) el contacto queda sin
 * nombre y se reintenta en su próximo mensaje.
 */
/** Súbelo cuando mejore la captura de foto: fuerza UN reintento inmediato en
 *  contactos que ya habían agotado su intento con la versión anterior. */
const AVATAR_TRY_VERSION = 3;

async function enrichContactName(
  organizationId: string,
  contactId: string,
  e: MessagingEvent,
  pageId: string,
): Promise<void> {
  try {
    const token = await pageToken(organizationId, pageId);
    const v = getEnv().META_GRAPH_VERSION;

    // La foto del remitente viene como campo profile_pic del PERFIL de
    // mensajería (PSID/IGSID) — el edge /picture no aplica a esos IDs. Si el
    // perfil directo está negado (acceso estándar, remitente público), no hay
    // foto disponible y quedan las iniciales.
    let avatarUrl: string | null = null;

    // Guarda nombre y/o foto en una sola pasada (avatarTriedAt evita reintentar
    // la foto en cada mensaje cuando Meta la niega).
    const saveProfile = (name: string | null, first?: string | null, last?: string | null) =>
      withTenant(organizationId, async (tx) => {
        const c = await tx.contact.findUnique({ where: { id: contactId }, select: { firstName: true, attributes: true } });
        const attrs = (c?.attributes as Record<string, unknown>) ?? {};
        await tx.contact.update({
          where: { id: contactId },
          data: {
            ...(name ? { profileName: name, ...(c?.firstName ? {} : { firstName: first ?? null, lastName: last ?? null }) } : {}),
            attributes: {
              ...attrs,
              ...(avatarUrl ? { avatarUrl, avatarFetchedAt: new Date().toISOString() } : {}),
              avatarTriedAt: new Date().toISOString(),
              avatarTryVersion: AVATAR_TRY_VERSION,
            } as object,
          },
        });
      });

    const fields = e.platform === "messenger" ? "first_name,last_name,profile_pic" : "name,username,profile_pic";
    const res = await fetchGraphWithProof(
      `https://graph.facebook.com/${v}/${encodeURIComponent(e.senderId)}?fields=${fields}&access_token=${encodeURIComponent(token)}`,
      token,
    );
    let json: any = await res.json().catch(() => ({}));
    if (res.ok && json?.profile_pic) avatarUrl = String(json.profile_pic);
    if (!res.ok) {
      // Acceso estándar: Meta niega el perfil directo del PSID/IGSID. Plan B
      // permitido: el nombre viene en los PARTICIPANTES de la conversación de
      // la página (mismo endpoint que el diagnóstico valida en verde).
      const platformParam = e.platform === "instagram" ? "&platform=instagram" : "";
      const conv = await fetchGraphWithProof(
        `https://graph.facebook.com/${v}/${encodeURIComponent(pageId)}/conversations?user_id=${encodeURIComponent(e.senderId)}&fields=${encodeURIComponent("participants{name,username,picture}")}${platformParam}&access_token=${encodeURIComponent(token)}`,
        token,
      );
      const cjson: any = await conv.json().catch(() => ({}));
      const parts: any[] = cjson?.data?.[0]?.participants?.data ?? [];
      const p = parts.find((x) => String(x?.id ?? "") === e.senderId);
      if (!avatarUrl && p?.picture?.data?.url && !p?.picture?.data?.is_silhouette) avatarUrl = String(p.picture.data.url);
      if (conv.ok && p && (p.name || p.username)) {
        json = { name: p.name ?? p.username ?? null, username: p.username ?? null };
      } else {
        // 3er intento: los participants a veces vienen SIN nombre (visto con
        // remitentes reales de Messenger). El "from" de los mensajes de la
        // misma conversación sí lo trae.
        const msgs = await fetchGraphWithProof(
          `https://graph.facebook.com/${v}/${encodeURIComponent(pageId)}/conversations?user_id=${encodeURIComponent(e.senderId)}&fields=${encodeURIComponent("messages.limit(5){from{name,username,picture}}")}${platformParam}&access_token=${encodeURIComponent(token)}`,
          token,
        );
        const mjson: any = await msgs.json().catch(() => ({}));
        const arr: any[] = mjson?.data?.[0]?.messages?.data ?? [];
        const from = arr.map((m) => m?.from).find((f) => String(f?.id ?? "") === e.senderId);
        if (!avatarUrl && from?.picture?.data?.url && !from?.picture?.data?.is_silhouette) avatarUrl = String(from.picture.data.url);
        if (!msgs.ok || !from || !(from.name || from.username)) {
          console.warn(
            `⚠ Perfil de ${e.platform} ${e.senderId} no disponible · directo: ${json?.error?.message ?? res.status} · participants: ${cjson?.error?.message ?? (p ? "sin nombre" : "sin match")} · messages.from: ${mjson?.error?.message ?? "sin nombre"}`,
          );
          await saveProfile(null); // conserva la foto si al menos eso se obtuvo
          return;
        }
        json = { name: from.name ?? null, username: from.username ?? null };
      }
    }
    const name: string | null =
      [json.first_name, json.last_name].filter(Boolean).join(" ") || json.name || json.username || null;
    if (!name) {
      await saveProfile(null);
      return;
    }
    const first = json.first_name ?? String(name).split(" ")[0];
    const last = json.last_name ?? (String(name).split(" ").slice(1).join(" ") || null);
    await saveProfile(name, first, last);
  } catch (err) {
    console.warn(`⚠ Enriquecimiento de perfil ${e.platform} falló: ${(err as Error).message}`);
  }
}

/**
 * C3 — qué ve el AGENTE cuando el cliente manda solo una foto, un audio o un archivo.
 *
 * Antes el cuerpo quedaba como `[image]`: en inglés, sin sujeto y sin decirle al agente qué
 * hacer con eso. El agente no recibe el archivo (la visión y la transcripción de Instagram
 * quedan para después), así que lo honesto es que SEPA que llegó algo, que no puede verlo y
 * que tiene que pedir el detalle por escrito — en vez de inventar una respuesta sobre una
 * imagen que nunca vio.
 */
export function descripcionDeAdjunto(tipo: string | null | undefined): string {
  const QUE: Record<string, string> = {
    image: "una foto",
    video: "un video",
    audio: "un audio",
    file: "un archivo",
    share: "algo que compartió",
    story_mention: "una mención en su historia",
  };
  const que = QUE[String(tipo ?? "")] ?? "un archivo";
  return `[El cliente envió ${que}. No puedes verlo ni escucharlo: pídele con amabilidad que te cuente por escrito lo que necesita.]`;
}

export async function processMessagingEvent(e: MessagingEvent): Promise<void> {
  const activo = await resolveMessagingTenant(e);
  if (!activo) {
    console.warn(`⚠ Mensaje de ${e.platform} para activo desconocido o desconectado ${e.channelExternalId} — descartado`);
    return;
  }
  const { organizationId } = activo;
  const channelType = e.platform === "messenger" ? "MESSENGER" : "INSTAGRAM";

  const result = await withTenant(organizationId, async (tx) => {
    // Idempotencia por mid
    const dup = await tx.message.findUnique({
      where: { organizationId_externalId: { organizationId, externalId: e.externalId } },
    });
    if (dup) return null;

    // Canal auto-creado por página/cuenta (config.pageId rutea el envío)
    const candidates = await tx.channelConnection.findMany({ where: { type: channelType as any } });
    let channel =
      candidates.find((c) => {
        const cfg = (c.config as any) ?? {};
        return String(cfg.pageId ?? "") === e.channelExternalId || String(cfg.igId ?? "") === e.channelExternalId;
      }) ?? null;
    if (!channel) {
      const nuevo = canalParaActivo(e, activo);
      channel = await tx.channelConnection.create({
        data: { organizationId, type: channelType as any, name: nuevo.name, status: nuevo.status, config: nuevo.config as object },
      });
    }

    // Identidad de la red (PSID/IGSID) — el contacto puede no tener teléfono
    let identity = await tx.contactIdentity.findUnique({
      where: { organizationId_channelType_externalId: { organizationId, channelType: channelType as any, externalId: e.senderId } },
      include: { contact: true },
    });
    let contact = identity?.contact ?? null;
    if (!contact) {
      contact = await tx.contact.create({
        data: { organizationId, source: e.platform, createdVia: "webhook", firstContactAt: new Date(), lastContactAt: new Date() },
      });
      await tx.contactIdentity.create({
        data: { organizationId, contactId: contact.id, channelType: channelType as any, externalId: e.senderId },
      });
    } else {
      await tx.contact.update({ where: { id: contact.id }, data: { lastContactAt: new Date() } });
    }

    let conversation = await tx.conversation.findFirst({
      where: { contactId: contact.id, channelConnectionId: channel.id, status: { in: ["OPEN", "PENDING"] } },
      orderBy: { createdAt: "desc" },
    });
    // REABRIR el hilo reciente (cerrado al confirmar la cita, etc.) en vez de crear uno nuevo:
    // así el mismo contacto no aparece "duplicado" en la bandeja al volver a escribir.
    if (!conversation) {
      const recent = await tx.conversation.findFirst({
        where: {
          contactId: contact.id,
          channelConnectionId: channel.id,
          status: "CLOSED",
          lastMessageAt: { gte: new Date(Date.now() - CONVERSATION_REOPEN_WINDOW_DAYS * 24 * 3600 * 1000) },
        },
        orderBy: { lastMessageAt: "desc" },
      });
      if (recent) conversation = await tx.conversation.update({ where: { id: recent.id }, data: { status: "OPEN" } });
    }
    let started = false;
    if (!conversation) {
      conversation = await tx.conversation.create({
        data: { organizationId, contactId: contact.id, channelConnectionId: channel.id, activeAgentId: channel.defaultAgentId ?? null, status: "OPEN" },
      });
      started = true;
    }
    // Canal inactivo o en error: el mensaje se guarda igual (el cliente no pierde historial),
    // nadie responde solo, y la conversación queda PENDIENTE para que la bandeja la muestre.
    const estado = estadoAlRecibir(channel.status, conversation.status);
    if (estado !== conversation.status) {
      conversation = await tx.conversation.update({ where: { id: conversation.id }, data: { status: estado as never } });
    }

    const body = e.text ?? descripcionDeAdjunto(e.attachmentType);
    await tx.message.create({
      data: {
        organizationId,
        conversationId: conversation.id,
        direction: "INBOUND",
        // D1.a — el mismo mapeo que WhatsApp: antes acá solo existían imagen y audio, así
        // que un sticker o el corazón de Instagram se guardaban como TEXT.
        type: mapMessagingAttachmentType(e.attachmentType) as never,
        body,
        payload: { platform: e.platform, senderId: e.senderId } as object,
        externalId: e.externalId,
        status: "DELIVERED",
        authorType: "CONTACT",
        sentAt: new Date(e.timestamp),
      },
    });
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: new Date(), lastMessagePreview: body.slice(0, 120), unreadCount: { increment: 1 } },
    });
    return {
      conversationId: conversation.id,
      contactId: contact.id,
      started,
      text: e.text ?? "",
      needsName: !contact.firstName && !contact.profileName,
      // Foto de perfil: si no hay, reintenta a lo más 1 vez cada 24 h (o de
      // inmediato si la versión de captura mejoró); si hay, se refresca
      // semanalmente (las URLs firmadas del CDN de Meta caducan).
      needsAvatar: (() => {
        const attrs = (contact.attributes as Record<string, any>) ?? {};
        if (attrs.avatarUrl) {
          const fetched = attrs.avatarFetchedAt ? new Date(String(attrs.avatarFetchedAt)).getTime() : 0;
          return Date.now() - fetched > 7 * 24 * 3_600_000;
        }
        if (Number(attrs.avatarTryVersion ?? 0) < AVATAR_TRY_VERSION) return true;
        const tried = attrs.avatarTriedAt ? new Date(String(attrs.avatarTriedAt)).getTime() : 0;
        return Date.now() - tried > 24 * 3_600_000;
      })(),
      pageId: String((channel.config as any)?.pageId ?? e.channelExternalId),
    };
  });

  if (!result) return; // duplicado

  if (result.needsName || result.needsAvatar) await enrichContactName(organizationId, result.contactId, e, result.pageId);

  await cancelTimersOnReply(organizationId, result.conversationId);

  const base = {
    organizationId,
    conversationId: result.conversationId,
    contactId: result.contactId,
    data: { text: result.text, isFirstMessage: result.started, channel: e.platform },
    occurredAt: new Date().toISOString(),
  };
  if (result.started) {
    await dispatchEvent({ ...base, type: "conversation_started" });
    await emitPlatformEvent(organizationId, "conversation.started", { conversationId: result.conversationId, contactId: result.contactId, channel: e.platform });
  }
  await dispatchEvent({ ...base, type: "message_received" });
  await emitPlatformEvent(organizationId, "message.received", { conversationId: result.conversationId, text: result.text.slice(0, 200), channel: e.platform });
  await notifyHumanAttendedMessage(organizationId, result.conversationId, result.text);

  // Turno del agente (objetivo pendiente primero, igual que WhatsApp)
  const objectiveHandled = await handlePendingObjective(organizationId, result.conversationId).catch(() => false);
  if (!objectiveHandled) {
    try {
      await runAgentTurn({ organizationId, conversationId: result.conversationId });
    } catch (err) {
      console.error(`✖ Turno de agente (${e.platform} ${result.conversationId}):`, (err as Error).message);
    }
  }

}
