#!/usr/bin/env node
/**
 * GRAPH DE JUGUETE para el stack de simulación (prelanzamiento, 12-dic-2026). Lo usan las olas
 * e2–e5 de `prelanzamiento.mjs` para conectar páginas, suscribir y desuscribir, mandar DMs y vencer
 * tokens SIN tocar Meta. La API y el worker llegan acá por `META_GRAPH_BASE_URL=http://mock-graph:4022`
 * (solo se acepta un host interno: ver `graphBaseUrl` en @conversia/config).
 *
 * Responde lo mínimo que usa la plataforma:
 *   GET    /{v}/me?fields=…               → { id, name }      (id estable por token)
 *   GET    /{v}/me/permissions            → todos los permisos concedidos
 *   GET    /{v}/{pageId}?fields=…         → página con su token y su Instagram (`ig_<pageId>`)
 *   GET    /{v}/ig_<id>?fields=username   → la cuenta IG
 *   POST   /{v}/{pageId}/subscribed_apps  → { success: true }
 *   DELETE /{v}/{pageId}/subscribed_apps  → { success: true }
 *   GET    /{v}/{pageId}/subscribed_apps  → la app suscrita (si lo está)
 *   POST   /{v}/{pageId}/messages         → { message_id }
 *   GET    /{v}/{pageId}/leadgen_forms    → { data: [] }
 *   GET    /{v}/oauth/access_token        → canje de código y de token largo
 *
 * Control (lo usa la prueba, no la plataforma):
 *   GET  /__llamadas            → todas las llamadas registradas
 *   POST /__reiniciar           → borra llamadas y configuración
 *   POST /__config  { tokens190: [...], fallaCanjeLargo: bool, expiresIn: n, paginas: [{ id, name }] }
 *
 * Un token que contenga alguna cadena de `tokens190` recibe el error 190 de Meta (token vencido o
 * revocado) en cualquier llamada.
 */
import { createServer } from "node:http";

const PUERTO = Number(process.env.PORT ?? 4022);
let llamadas = [];
let capi = []; // L2 — eventos recibidos por la API de Conversiones
let config = { tokens190: [], fallaCanjeLargo: false, expiresIn: 5184000 };
const suscritas = new Set();

const json = (res, status, cuerpo) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(cuerpo));
};
const hashCorto = (s) => {
  let h = 0;
  for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h.toString(36);
};

createServer(async (req, res) => {
  const url = new URL(req.url, "http://mock-graph");
  let cuerpo = "";
  for await (const parte of req) cuerpo += parte;
  const partes = url.pathname.split("/").filter(Boolean); // [v, id, edge?]
  const token = url.searchParams.get("access_token") ?? (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");

  if (url.pathname === "/__llamadas") return json(res, 200, llamadas);
  // L2 — lo que recibió la API de Conversiones, entero (la ola cuenta Purchase, valor y duplicados).
  if (url.pathname === "/__capi") return json(res, 200, capi);
  if (url.pathname === "/__reiniciar") {
    llamadas = [];
    capi = [];
    config = { tokens190: [], fallaCanjeLargo: false, expiresIn: 5184000 };
    suscritas.clear();
    return json(res, 200, { ok: true });
  }
  if (url.pathname === "/__config") {
    config = { ...config, ...JSON.parse(cuerpo || "{}") };
    return json(res, 200, config);
  }

  llamadas.push({ metodo: req.method, ruta: url.pathname, query: Object.fromEntries(url.searchParams), token: token ? `…${token.slice(-10)}` : null, cuerpo: cuerpo ? cuerpo.slice(0, 500) : null, at: Date.now() });

  if (token && config.tokens190.some((t) => token.includes(t))) {
    return json(res, 400, { error: { message: "Error validating access token: Session has expired.", type: "OAuthException", code: 190, error_subcode: 463 } });
  }

  const [, id, edge] = partes;
  // L2 — API de Conversiones: POST /{v}/{dataset}/events. Con `__config {"capiFalla": true}` simula a
  // Meta caído, para probar que el evento queda en la cola pendiente y sale después.
  if (edge === "events" && req.method === "POST") {
    if (config.capiFalla) return json(res, 503, { error: { message: "mock-graph: Meta caído (simulado)", code: 2 } });
    let datos = [];
    try {
      datos = JSON.parse(cuerpo || "{}").data ?? [];
    } catch {
      return json(res, 400, { error: { message: "mock-graph: cuerpo inválido", code: 100 } });
    }
    for (const e of datos) capi.push({ dataset: id, ...e, recibidoEn: Date.now() });
    return json(res, 200, { events_received: datos.length, fbtrace_id: `mock_${Date.now()}` });
  }
  // Canje del código (OAuth) y del token de corta a larga duración.
  if (id === "oauth" && edge === "access_token") {
    if (url.searchParams.get("grant_type") === "fb_exchange_token") {
      if (config.fallaCanjeLargo) return json(res, 400, { error: { message: "Invalid fb_exchange_token", code: 100 } });
      return json(res, 200, { access_token: `largo_${url.searchParams.get("fb_exchange_token")}`, token_type: "bearer", expires_in: config.expiresIn });
    }
    return json(res, 200, { access_token: `corto_${url.searchParams.get("code") ?? "x"}`, token_type: "bearer", expires_in: 3600 });
  }
  if (id === "me" && edge === "permissions") {
    const permisos = ["pages_show_list", "pages_read_engagement", "pages_manage_metadata", "pages_manage_ads", "leads_retrieval", "ads_management", "business_management", "pages_messaging", "instagram_basic", "instagram_manage_messages"];
    return json(res, 200, { data: permisos.map((permission) => ({ permission, status: "granted" })) });
  }
  if (id === "me" && !edge) return json(res, 200, { id: `meta-user-${hashCorto(token)}`, name: "Cuenta de prueba" });
  // Las páginas que administra el usuario (`/integrations/meta-crm/pages`). Un código de
  // autorización `PAGINA-<id>` trae SU página (el token lleva el código adentro): así dos jornadas
  // en paralelo no se pisan la configuración global. Si no, las que diga `__config`.
  if (id === "me" && edge === "accounts") {
    const propia = /PAGINA-(\d+)/.exec(token ?? "");
    const paginas = propia ? [{ id: propia[1], name: `Página ${propia[1]}` }] : (config.paginas ?? []);
    return json(res, 200, { data: paginas.map((p) => ({ id: String(p.id), name: p.name ?? `Página ${p.id}` })) });
  }

  if (edge === "subscribed_apps") {
    if (req.method === "POST") {
      suscritas.add(id);
      return json(res, 200, { success: true });
    }
    if (req.method === "DELETE") {
      suscritas.delete(id);
      return json(res, 200, { success: true });
    }
    return json(res, 200, { data: suscritas.has(id) ? [{ id: process.env.META_CRM_APP_ID ?? "app", name: "Conversia", subscribed_fields: ["messages"] }] : [] });
  }
  if (edge === "messages" && req.method === "POST") return json(res, 200, { recipient_id: "x", message_id: `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` });
  if (edge === "leadgen_forms") return json(res, 200, { data: [] });
  if (edge === "picture") return json(res, 200, { data: { url: "https://example.invalid/foto.jpg" } });

  if (id && !edge) {
    if (id.startsWith("ig_")) return json(res, 200, { id, username: `cuenta_${id.slice(3)}`, profile_picture_url: "https://example.invalid/ig.jpg" });
    // Una página: su token de página y su Instagram vinculado.
    return json(res, 200, { id, name: `Página ${id}`, access_token: `pagina_${id}`, instagram_business_account: { id: `ig_${id}` } });
  }
  return json(res, 404, { error: { message: `mock-graph: ruta desconocida ${req.method} ${url.pathname}`, code: 803 } });
}).listen(PUERTO, () => console.log(`mock-graph escuchando en :${PUERTO}`));
