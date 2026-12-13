import { fetchGraphWithProof, getEnv } from "@conversia/config";
import { getAdminPrisma, raiseException, withTenant } from "@conversia/database";
import { createHash } from "node:crypto";
import { resolveMetaLeadToken } from "./meta-token";
import { marcarConexionMetaCaida } from "./meta-crm-token-health.js";

// Envío saliente a Messenger / Instagram Direct (ambos via POST {pageId}/messages
// con token de PÁGINA). Regla dura de Meta: ventana de 24 h desde el último
// mensaje del contacto; fuera de ella NO hay plantillas (a diferencia de
// WhatsApp) → el mensaje falla con un error claro.

const pageTokenCache = new Map<string, { token: string; at: number }>();
const PAGE_TOKEN_TTL = 60 * 60 * 1000;

/**
 * La caché del token de página va por PÁGINA + TOKEN DEL TENANT (prelanzamiento, 12-dic-2026): antes
 * iba solo por página, así que reconectar Instagram tardaba hasta una hora en surtir efecto —se
 * seguía usando el token de página derivado del token viejo—. Con el token en la clave, reconectar
 * cambia la clave y vale al instante.
 */
const claveDeCache = (pageId: string, userToken: string) => `${pageId}:${createHash("sha256").update(userToken).digest("hex").slice(0, 16)}`;

/** Olvida los tokens de página cacheados de esa página (se llama ante un 190). */
export function olvidarTokenDePagina(pageId: string): void {
  for (const k of [...pageTokenCache.keys()]) if (k.startsWith(`${pageId}:`)) pageTokenCache.delete(k);
}

/** Token de página derivado del token del tenant (CRM primero), con caché 1 h. */
export async function pageToken(organizationId: string, pageId: string): Promise<string> {
  const userToken = await resolveMetaLeadToken(organizationId);
  if (!userToken) throw new Error("Sin token de Meta: conecta Meta CRM en Integraciones");
  const cached = pageTokenCache.get(claveDeCache(pageId, userToken));
  if (cached && Date.now() - cached.at < PAGE_TOKEN_TTL) return cached.token;
  const v = getEnv().META_GRAPH_VERSION;
  const res = await fetchGraphWithProof(
    `https://graph.facebook.com/${v}/${encodeURIComponent(pageId)}?fields=access_token&access_token=${encodeURIComponent(userToken)}`,
    userToken,
  );
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`Sin acceso de administración a la página ${pageId}: ${json?.error?.message ?? res.status}`);
  }
  pageTokenCache.set(claveDeCache(pageId, userToken), { token: json.access_token, at: Date.now() });
  return json.access_token;
}

export interface MessagingChannelInfo {
  channelType: "MESSENGER" | "INSTAGRAM";
  /** Página por la que se responde. `null` = Instagram sin página vinculada: no se puede responder. */
  pageId: string | null;
}

/** ¿Es un canal de mensajería de redes? Devuelve pageId de su config. */
export function messagingChannelInfo(channel: { type: string; config: unknown } | null): MessagingChannelInfo | null {
  if (!channel) return null;
  const cfg = (channel.config as Record<string, any>) ?? {};
  if (channel.type === "MESSENGER" && cfg.pageId) return { channelType: "MESSENGER", pageId: String(cfg.pageId) };
  // Instagram: los envíos van por la PÁGINA vinculada (config.pageId), NUNCA por el IG id: pedirle
  // el token de página a `/{igId}` falla siempre («Sin acceso de administración a la página»).
  if (channel.type === "INSTAGRAM" && (cfg.pageId || cfg.igId)) {
    return { channelType: "INSTAGRAM", pageId: cfg.pageId ? String(cfg.pageId) : null };
  }
  return null;
}

/**
 * Resultado del envío por página. C3 — hace falta distinguir "no se pudo" de "no
 * correspondía": fuera de la ventana de 24 h de Meta no hay nada roto, simplemente no se
 * puede escribir primero, y un flujo no debería fallar por eso.
 */
export type ResultadoEnvioPagina = "no-aplica" | "enviado" | "omitido-ventana" | "sin-identidad" | "fallo";

/**
 * Envía texto a un contacto de Messenger/IG y actualiza el estado del mensaje.
 * Devuelve true si el canal ERA de mensajería (haya salido bien o mal).
 */
export async function trySendMessagingReply(
  organizationId: string,
  conversationId: string,
  messageId: string,
  text: string,
): Promise<boolean> {
  return (await enviarPorPagina(organizationId, conversationId, messageId, text)) !== "no-aplica";
}

/** Igual que `trySendMessagingReply`, pero contando QUÉ pasó. */
export async function enviarPorPagina(
  organizationId: string,
  conversationId: string,
  messageId: string,
  text: string,
): Promise<ResultadoEnvioPagina> {
  const info = await withTenant(organizationId, async (tx) => {
    const conversation = await tx.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation?.channelConnectionId) return null;
    const channel = await tx.channelConnection.findUnique({ where: { id: conversation.channelConnectionId } });
    const mi = messagingChannelInfo(channel);
    if (!mi) return null;
    const identity = await tx.contactIdentity.findFirst({
      where: { contactId: conversation.contactId, channelType: mi.channelType as any },
      select: { externalId: true },
    });
    const lastInbound = await tx.message.findFirst({
      where: { conversationId, direction: "INBOUND", type: { notIn: ["SYSTEM", "NOTE"] } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    return { mi, channelId: channel!.id, recipientId: identity?.externalId ?? null, lastInboundAt: lastInbound?.createdAt ?? null };
  });
  if (!info) return "no-aplica"; // no es un canal de mensajería de redes

  const fail = (error: string) =>
    withTenant(organizationId, (tx) => tx.message.update({ where: { id: messageId }, data: { status: "FAILED", error: error.slice(0, 500) } }));

  // Instagram sin página vinculada: no se intenta el envío (fallaría igual). El canal queda en
  // `error` —la pantalla ofrece reconectar y, desde la etapa 6, nadie responde por él— y el
  // equipo se entera por la cola de excepciones.
  if (!info.mi.pageId) {
    await withTenant(organizationId, (tx) => tx.channelConnection.update({ where: { id: info.channelId }, data: { status: "error" } })).catch(() => undefined);
    await raiseException(getAdminPrisma(), {
      organizationId,
      type: "instagram_sin_pagina",
      severity: "warning",
      title: "Instagram sin página vinculada: no se puede responder",
      detail: "El canal de Instagram no tiene la página de Facebook por la que se responden sus mensajes. Hay que reconectarlo desde Canales.",
      dedupeKey: info.channelId,
    }).catch(() => undefined);
    await fail("Instagram sin página vinculada: reconéctalo desde Canales para poder responder.");
    return "fallo";
  }
  const pageIdDelEnvio: string = info.mi.pageId;

  if (!info.recipientId) {
    await fail("Contacto sin identidad de la red (PSID/IGSID) — no se puede responder");
    return "sin-identidad";
  }
  // Ventana de 24 h (sin plantillas en IG/Messenger: fuera de ventana no hay envío)
  if (!info.lastInboundAt || Date.now() - info.lastInboundAt.getTime() > 24 * 3600 * 1000) {
    await fail("Fuera de la ventana de 24 h de Meta: el contacto debe escribir primero para poder responderle");
    return "omitido-ventana";
  }

  const enviar = async () => {
    const token = await pageToken(organizationId, pageIdDelEnvio);
    const v = getEnv().META_GRAPH_VERSION;
    const res = await fetchGraphWithProof(
      `https://graph.facebook.com/${v}/${encodeURIComponent(pageIdDelEnvio)}/messages?access_token=${encodeURIComponent(token)}`,
      token,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ recipient: { id: info.recipientId }, messaging_type: "RESPONSE", message: { text } }),
      },
    );
    const json: any = await res.json().catch(() => ({}));
    return { res, json };
  };
  try {
    let { res, json } = await enviar();
    // 190 = token de página vencido o revocado. Se olvida el cacheado y se reintenta UNA vez (si el
    // cliente acaba de reconectar, el token nuevo ya sirve); si vuelve a dar 190, la conexión se
    // marca caída —canales en `error`, aviso al dueño— en vez de fallar mensaje a mensaje en silencio.
    if (!res.ok && Number(json?.error?.code) === 190) {
      olvidarTokenDePagina(pageIdDelEnvio);
      ({ res, json } = await enviar());
      if (!res.ok && Number(json?.error?.code) === 190) {
        await marcarConexionMetaCaida(organizationId, `envío rechazado (190): ${json?.error?.message ?? ""}`);
        await fail("Instagram y Messenger se desconectaron: reconéctalos desde Canales para que el asistente siga respondiendo.");
        return "fallo";
      }
    }
    if (!res.ok) throw new Error(json?.error?.message ?? `Graph ${res.status}`);
    await withTenant(organizationId, (tx) =>
      tx.message.update({ where: { id: messageId }, data: { status: "SENT", externalId: json.message_id ?? null, sentAt: new Date() } }),
    );
  } catch (err) {
    await fail((err as Error).message);
    return "fallo";
  }
  return "enviado";
}
