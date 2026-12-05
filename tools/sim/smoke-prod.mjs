#!/usr/bin/env node
/**
 * smoke-prod.mjs — Suite de humo CONTRA PRODUCCIÓN REAL (post-deploy).
 *
 * Node >=18, SIN dependencias (fetch nativo). SOLO LECTURA: jamás escribe ni muta datos
 * en producción (ningún POST que cambie estado; solo GET/OPTIONS y POST de VALIDACIÓN
 * que el backend rechaza por diseño — webhook mock sin token, mock-confirm sin sesión,
 * API key inválida).
 *
 * Contexto: el 17-oct-2026 se escaparon a prod tres bugs de ENTORNO (bundle sin
 * NEXT_PUBLIC_API_URL → localhost; CORS solo app.conversia.cl; HTML con s-maxage=1año).
 * Esta suite VERIFICA que esos arreglos se sostienen y caza toda la familia.
 *
 * Uso:   node tools/sim/smoke-prod.mjs
 * Salida: resumen PASS/FAIL legible + JSON en tools/sim/out/smoke-prod-<ISO>.json
 * Código de salida: 0 si todo PASS/WARN/SKIP; 1 si hay algún FAIL.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// ───────────────────────────── Configuración ─────────────────────────────

const API = "https://api-production-cf8e.up.railway.app";

// Dominios que deben estar ARRIBA (200 + TLS válido).
const DOMAINS = {
  "conversia.cl": "https://conversia.cl",
  "www.conversia.cl": "https://www.conversia.cl",
  "app.conversia.cl": "https://app.conversia.cl",
  "tubot.cl": "https://tubot.cl",
};

// Fronts de Conversia (comparten un solo deploy de conversia-web detrás de Cloudflare).
const CONVERSIA_WEB = ["https://app.conversia.cl", "https://conversia.cl"];

// Rutas servidas cuyo bundle hay que auditar (en ambos orígenes de Conversia).
const BUNDLE_ROUTES = ["/", "/crear", "/registro", "/login"];

// Orígenes que DEBEN poder llamar la API por CORS (hallazgo 17-oct: la landing en
// conversia.cl/www.conversia.cl quedaba bloqueada en silencio).
const CORS_CONVERSIA = ["https://conversia.cl", "https://www.conversia.cl", "https://app.conversia.cl"];
// TuBot (solo lectura): el apex y www se permiten por la lógica apex/www del backend.
// app.tubot.cl depende de WEB_URL del servicio y puede NO estar permitido → informativo.
const CORS_TUBOT_REQUIRED = ["https://tubot.cl"];
const CORS_TUBOT_INFO = ["https://www.tubot.cl", "https://app.tubot.cl"];
// Control negativo: un origen ajeno JAMÁS debe ser reflejado por CORS.
const CORS_EVIL = "https://evil.example";

// Único literal localhost permitido en el bundle (fallback documentado de api-base.ts).
const ALLOWED_LOCAL_FALLBACK = "http://localhost:4000";
// Señal de que el build llevó la URL pública (o al menos el fallback) — nunca un build "pelado".
const PUBLIC_API_MARKERS = ["api-production-cf8e", "api.conversia.cl"];

// Umbrales (criterios del prompt §1).
const MIN_VERTICALS = 14; // ≥14 rubros tras el seed
const MIN_PACKS = 3; // 3 packs de conversación
const MIN_PLANS = 1; // ≥1 plan público de conversia
const MAX_HTML_SMAXAGE = 300; // s-maxage del HTML ≤ 300s (el bug era 31536000)

const FETCH_TIMEOUT_MS = 20000;

// ───────────────────────────── Utilidades ─────────────────────────────

const C = (() => {
  const on = process.stdout.isTTY && !process.env.NO_COLOR;
  const w = (code) => (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return { green: w(32), red: w(31), yellow: w(33), gray: w(90), bold: w(1), cyan: w(36) };
})();

/** fetch con timeout (AbortController). Nunca cuelga la suite. */
async function fetchT(url, init = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

/** Extrae las URLs de chunks JS de Next referenciadas en un HTML (resueltas al origen). */
function extractChunks(html, origin) {
  const rels = [...html.matchAll(/\/_next\/static\/[^"'\s)\\]+?\.js/g)].map((m) => m[0]);
  return [...new Set(rels)].map((r) => origin + r);
}

/** Huella de build: hashes de los chunks estables (webpack + main-app). App Router no
 *  expone "buildId" en el HTML, así que estos hashes identifican el deploy. */
function buildFingerprint(html) {
  const wp = html.match(/webpack-([a-f0-9]+)\.js/);
  const ma = html.match(/main-app-([a-f0-9]+)\.js/);
  if (wp || ma) return `webpack:${wp ? wp[1] : "?"}|main-app:${ma ? ma[1] : "?"}`;
  // Fallback: lista ordenada de basenames de chunks.
  const names = [...new Set([...html.matchAll(/\/_next\/static\/chunks\/([^"'\s)\\]+?\.js)/g)].map((m) => m[1]))].sort();
  return "chunks:" + names.join(",");
}

/** Parsea Cache-Control a un objeto { 'max-age': 0, 's-maxage': 60, ... }. */
function parseCacheControl(h) {
  const out = {};
  for (const part of String(h || "").split(",")) {
    const [k, v] = part.trim().split("=");
    if (!k) continue;
    out[k.toLowerCase()] = v === undefined ? true : Number(v);
  }
  return out;
}

/** Devuelve la directiva connect-src de una CSP (o null). */
function cspConnectSrc(csp) {
  const m = String(csp || "").split(";").map((s) => s.trim()).find((d) => d.toLowerCase().startsWith("connect-src"));
  return m || null;
}

// ───────────────────────────── Motor de checks ─────────────────────────────

const results = [];

/** Envuelve un check: una excepción NO aborta el resto de la suite. */
async function runCheck(id, title, fn) {
  const started = Date.now();
  try {
    const r = await fn();
    results.push({ id, title, status: r.status, detail: r.detail, extra: r.extra ?? null, ms: Date.now() - started });
  } catch (e) {
    results.push({ id, title, status: "FAIL", detail: `Excepción no controlada: ${e.message}`, extra: null, ms: Date.now() - started });
  }
}

/** Combina sub-resultados booleanos en un status global. */
function rollup(subs) {
  // subs: [{ ok:boolean, label:string }]
  const failed = subs.filter((s) => s.ok === false);
  const status = failed.length === 0 ? "PASS" : "FAIL";
  const detail = subs.map((s) => `${s.ok === false ? "✗" : s.ok === true ? "✓" : "·"} ${s.label}`).join("\n    ");
  return { status, detail, extra: { subs } };
}

// ───────────────────────────── Checks ─────────────────────────────

// 1. Dominios arriba (+ API /health): 200 y TLS válido (fetch rechaza TLS inválido).
async function checkDomainsUp() {
  const subs = [];
  for (const [name, url] of Object.entries(DOMAINS)) {
    try {
      const r = await fetchT(url, { redirect: "follow" });
      subs.push({ ok: r.status === 200, label: `${name} → HTTP ${r.status} (TLS OK)` });
    } catch (e) {
      subs.push({ ok: false, label: `${name} → ERROR ${e.message}` });
    }
  }
  try {
    const r = await fetchT(API + "/health");
    const body = await r.json().catch(() => ({}));
    const ok = r.status === 200 && body?.ok === true;
    subs.push({ ok, label: `API /health → HTTP ${r.status} (${body?.env ?? "?"})` });
  } catch (e) {
    subs.push({ ok: false, label: `API /health → ERROR ${e.message}` });
  }
  return rollup(subs);
}

// 2. Bundle sin parámetros locales + con la URL pública de la API.
async function checkBundleNoLocal() {
  const subs = [];
  const scannedChunks = new Set();
  let anyPublicApi = false;
  const offenders = [];

  for (const origin of CONVERSIA_WEB) {
    for (const route of BUNDLE_ROUTES) {
      let html;
      try {
        const r = await fetchT(origin + route, { redirect: "follow" });
        if (r.status !== 200) {
          subs.push({ ok: null, label: `${origin}${route} → HTTP ${r.status} (sin HTML que auditar)` });
          continue;
        }
        html = await r.text();
      } catch (e) {
        subs.push({ ok: false, label: `${origin}${route} → ERROR ${e.message}` });
        continue;
      }
      for (const chunkUrl of extractChunks(html, origin)) {
        if (scannedChunks.has(chunkUrl)) continue;
        scannedChunks.add(chunkUrl);
        try {
          const cr = await fetchT(chunkUrl);
          const txt = await cr.text();
          // Quita el fallback documentado antes de buscar restos locales. Solo nos importa una
          // URL local REAL (host local CON PUERTO, p. ej. localhost:4000 / 127.0.0.1:4000); un
          // hostname pelado "127.0.0.1" / "localhost" es una comparación legítima en api-base.ts
          // (`host !== "127.0.0.1"`), no una URL filtrada → no debe marcar.
          const scrub = txt.split(ALLOWED_LOCAL_FALLBACK).join("");
          const hasLocalColon = /localhost:\d/.test(scrub);
          const has127 = /127\.0\.0\.1:\d/.test(scrub);
          if (hasLocalColon || has127) {
            offenders.push(`${chunkUrl} (${hasLocalColon ? "localhost:<puerto>" : ""}${has127 ? " 127.0.0.1:<puerto>" : ""})`);
          }
          if (PUBLIC_API_MARKERS.some((m) => txt.includes(m))) anyPublicApi = true;
        } catch (e) {
          subs.push({ ok: false, label: `chunk ${chunkUrl} → ERROR ${e.message}` });
        }
      }
    }
  }

  subs.push({ ok: offenders.length === 0, label: offenders.length === 0 ? `0 chunks con localhost/127.0.0.1 (de ${scannedChunks.size} escaneados)` : `CHUNKS CON LOCALHOST: ${offenders.join("; ")}` });
  subs.push({ ok: anyPublicApi, label: anyPublicApi ? `URL pública de la API presente en el bundle` : `NINGÚN chunk contiene la URL pública (${PUBLIC_API_MARKERS.join("/")}) → posible build SIN NEXT_PUBLIC_API_URL` });
  return rollup(subs);
}

// 3. CORS por dominio (preflight OPTIONS con Origin).
async function checkCors() {
  const subs = [];
  async function preflight(origin) {
    const r = await fetchT(API + "/public/verticals", { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET" } });
    return r.headers.get("access-control-allow-origin");
  }
  for (const origin of CORS_CONVERSIA) {
    try {
      const acao = await preflight(origin);
      subs.push({ ok: acao === origin, label: `Conversia ${origin} → ACAO=${acao ?? "(ausente)"}` });
    } catch (e) {
      subs.push({ ok: false, label: `Conversia ${origin} → ERROR ${e.message}` });
    }
  }
  for (const origin of CORS_TUBOT_REQUIRED) {
    try {
      const acao = await preflight(origin);
      subs.push({ ok: acao === origin, label: `TuBot ${origin} → ACAO=${acao ?? "(ausente)"}` });
    } catch (e) {
      subs.push({ ok: false, label: `TuBot ${origin} → ERROR ${e.message}` });
    }
  }
  for (const origin of CORS_TUBOT_INFO) {
    try {
      const acao = await preflight(origin);
      // Informativo (no hace fallar): depende de WEB_URL del servicio TuBot.
      subs.push({ ok: null, label: `TuBot ${origin} → ACAO=${acao ?? "(ausente)"} ${acao === origin ? "(permitido)" : "(no permitido — informativo)"}` });
    } catch (e) {
      subs.push({ ok: null, label: `TuBot ${origin} → ERROR ${e.message} (informativo)` });
    }
  }
  // Control negativo: un origen ajeno NO debe ser reflejado.
  try {
    const acao = await preflight(CORS_EVIL);
    subs.push({ ok: acao !== CORS_EVIL, label: `Control negativo ${CORS_EVIL} → ACAO=${acao ?? "(ausente)"} ${acao === CORS_EVIL ? "(¡REFLEJADO! CORS demasiado abierto)" : "(rechazado correctamente)"}` });
  } catch (e) {
    subs.push({ ok: false, label: `Control negativo → ERROR ${e.message}` });
  }
  return rollup(subs);
}

// 4. Endpoints públicos del funnel.
async function checkPublicEndpoints() {
  const subs = [];
  async function getJson(path) {
    const r = await fetchT(API + path);
    const body = await r.json().catch(() => null);
    return { status: r.status, body };
  }
  try {
    const { status, body } = await getJson("/public/verticals");
    const n = Array.isArray(body) ? body.length : -1;
    subs.push({ ok: status === 200 && n >= MIN_VERTICALS, label: `/public/verticals → HTTP ${status}, ${n} rubros (esperado ≥${MIN_VERTICALS})` });
  } catch (e) {
    subs.push({ ok: false, label: `/public/verticals → ERROR ${e.message}` });
  }
  try {
    const { status, body } = await getJson("/public/conversation-packs?brand=conversia");
    const n = Array.isArray(body) ? body.length : -1;
    subs.push({ ok: status === 200 && n >= MIN_PACKS, label: `/public/conversation-packs?brand=conversia → HTTP ${status}, ${n} packs (esperado ≥${MIN_PACKS})` });
  } catch (e) {
    subs.push({ ok: false, label: `/public/conversation-packs → ERROR ${e.message}` });
  }
  try {
    const { status, body } = await getJson("/public/plans?brand=conversia");
    const n = Array.isArray(body) ? body.length : -1;
    subs.push({ ok: status === 200 && n >= MIN_PLANS, label: `/public/plans?brand=conversia → HTTP ${status}, ${n} planes (esperado ≥${MIN_PLANS})` });
  } catch (e) {
    subs.push({ ok: false, label: `/public/plans → ERROR ${e.message}` });
  }
  try {
    const r = await fetchT(API + "/billing/plans");
    subs.push({ ok: r.status === 401, label: `/billing/plans (sin auth) → HTTP ${r.status} (esperado 401)` });
  } catch (e) {
    subs.push({ ok: false, label: `/billing/plans → ERROR ${e.message}` });
  }
  return rollup(subs);
}

// 5. Cabeceras (CSP/connect-src, Cache-Control del HTML, immutable en estáticos, HSTS).
async function checkHeaders() {
  const subs = [];
  const sample = "https://app.conversia.cl/";
  let r;
  try {
    r = await fetchT(sample, { redirect: "follow" });
  } catch (e) {
    return { status: "FAIL", detail: `No se pudo leer ${sample}: ${e.message}`, extra: null };
  }
  const csp = r.headers.get("content-security-policy");
  const connect = cspConnectSrc(csp);
  const cspOk = Boolean(csp) && Boolean(connect) && PUBLIC_API_MARKERS.some((m) => connect.includes(m));
  subs.push({ ok: cspOk, label: csp ? `CSP presente; connect-src ${connect ? (cspOk ? "incluye la API" : "NO incluye la API → " + connect) : "AUSENTE"}` : "CSP AUSENTE en el HTML" });

  const cc = r.headers.get("cache-control");
  const parsed = parseCacheControl(cc);
  const effective = parsed["s-maxage"] !== undefined ? parsed["s-maxage"] : parsed["max-age"];
  const cacheOk = typeof effective === "number" && !Number.isNaN(effective) && effective <= MAX_HTML_SMAXAGE;
  subs.push({ ok: cacheOk, label: `HTML Cache-Control: "${cc}" (efectivo ${effective}s ≤ ${MAX_HTML_SMAXAGE}; cf-cache=${r.headers.get("cf-cache-status") ?? "n/a"})` });

  const hsts = r.headers.get("strict-transport-security");
  subs.push({ ok: Boolean(hsts && /max-age=\d+/.test(hsts)), label: `HSTS: ${hsts ?? "AUSENTE"}` });

  // Referente: la vitrina manda su ORIGEN (sin él, Meta no sabe de dónde viene el evento y la
  // atribución del anuncio se degrada) y el panel no manda nada (la ruta puede ser información).
  // Hasta el 5-dic-2026 la vitrina servía `no-referrer`: la regla de marketing iba antes de
  // `/:path*` y en Next gana la ÚLTIMA. Nada lo notaba.
  for (const [pagina, esperada] of [
    ["https://conversia.cl/", "strict-origin-when-cross-origin"],
    ["https://conversia.cl/precios", "strict-origin-when-cross-origin"],
    ["https://app.conversia.cl/inicio", "no-referrer"],
  ]) {
    try {
      const pr = await fetchT(`${pagina}?nc=${Date.now()}`, { redirect: "manual" });
      const politica = pr.headers.get("referrer-policy");
      subs.push({ ok: politica === esperada, label: `Referrer-Policy ${pagina}: «${politica ?? "AUSENTE"}»${politica === esperada ? "" : ` (se espera «${esperada}»)`}` });
    } catch (e) {
      subs.push({ ok: false, label: `Referrer-Policy ${pagina} → ERROR ${e.message}` });
    }
  }

  // immutable en un chunk estático versionado por hash.
  try {
    const chunks = extractChunks(await r.clone().text(), "https://app.conversia.cl");
    if (chunks.length) {
      const sr = await fetchT(chunks[0]);
      const scc = sr.headers.get("cache-control") || "";
      subs.push({ ok: /immutable/.test(scc), label: `/_next/static → "${scc}" ${/immutable/.test(scc) ? "(immutable ✓)" : "(sin immutable)"}` });
    } else {
      subs.push({ ok: null, label: "No se hallaron chunks estáticos para validar immutable" });
    }
  } catch (e) {
    subs.push({ ok: false, label: `static immutable → ERROR ${e.message}` });
  }
  return rollup(subs);
}

// 6. Caché/versión: chunks referenciados existen (200) + mismo build entre dominios.
async function checkCacheVersion() {
  const subs = [];
  const fp = {};
  for (const origin of CONVERSIA_WEB) {
    try {
      const r = await fetchT(origin + "/", { redirect: "follow" });
      const html = await r.text();
      fp[origin] = buildFingerprint(html);
      const chunks = extractChunks(html, origin);
      let missing = 0;
      for (const c of chunks) {
        try {
          const cr = await fetchT(c, { method: "GET" });
          if (cr.status !== 200) missing++;
        } catch {
          missing++;
        }
      }
      subs.push({ ok: missing === 0, label: `${origin} → ${chunks.length} chunks, ${missing} rotos (HTML viejo apuntando a chunks purgados si >0). build=${fp[origin]}` });
    } catch (e) {
      subs.push({ ok: false, label: `${origin} → ERROR ${e.message}` });
      fp[origin] = `ERROR:${e.message}`;
    }
  }
  const a = fp["https://app.conversia.cl"];
  const b = fp["https://conversia.cl"];
  subs.push({ ok: Boolean(a) && a === b, label: `Mismo build en app.conversia.cl y conversia.cl: ${a === b ? "SÍ" : "NO"} (app=${a} | apex=${b})` });
  return rollup(subs);
}

// 7. Enlaces internos de la landing (sin 404 en la ruta de campaña).
async function checkInternalLinks() {
  const subs = [];
  const origin = "https://conversia.cl";
  let html;
  try {
    const r = await fetchT(origin + "/", { redirect: "follow" });
    html = await r.text();
  } catch (e) {
    return { status: "FAIL", detail: `No se pudo leer la landing: ${e.message}`, extra: null };
  }
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  const internal = [...new Set(hrefs.filter((h) => h.startsWith("/") && !h.startsWith("//") && !h.startsWith("/#")))];
  if (internal.length === 0) {
    subs.push({ ok: null, label: "La landing no expone enlaces internos en el HTML inicial (SPA cliente)" });
  }
  for (const href of internal) {
    try {
      const r = await fetchT(origin + href, { redirect: "follow" });
      subs.push({ ok: r.status < 400, label: `${href} → HTTP ${r.status}` });
    } catch (e) {
      subs.push({ ok: false, label: `${href} → ERROR ${e.message}` });
    }
  }
  return rollup(subs);
}

// 8. Consola limpia: requiere navegador headless. No hay puppeteer/playwright → SKIP.
async function checkConsoleClean() {
  const candidates = ["puppeteer", "playwright", "playwright-core", "puppeteer-core"];
  const found = [];
  for (const mod of candidates) {
    try {
      await import(mod);
      found.push(mod);
    } catch {
      /* no instalado */
    }
  }
  if (found.length === 0) {
    return { status: "SKIP", detail: "Sin navegador headless (puppeteer/playwright) en node_modules; no se agrega dependencia. Verificación de consola manual.", extra: null };
  }
  return { status: "WARN", detail: `Navegador headless disponible (${found.join(", ")}) pero la automatización de consola no está implementada en este script (se mantiene sin dependencias).`, extra: null };
}

// 9. Seguridad de borde (no destructivo): respuestas de RECHAZO esperadas.
async function checkSecurityEdges() {
  const subs = [];
  // Webhook con payload mock: → 403 (canal de simulación cerrado en prod).
  try {
    const r = await fetchT(API + "/webhooks/whatsapp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ note: "mock:qa-smoke", entry: [] }),
    });
    subs.push({ ok: r.status === 403, label: `POST /webhooks/whatsapp (payload mock:, sin token) → HTTP ${r.status} (esperado 403)` });
  } catch (e) {
    subs.push({ ok: false, label: `/webhooks/whatsapp → ERROR ${e.message}` });
  }
  // mock-confirm sin sesión → 401.
  try {
    const r = await fetchT(API + "/billing/mock-confirm", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ planCode: "qa-smoke-noop" }),
    });
    subs.push({ ok: r.status === 401, label: `POST /billing/mock-confirm (sin sesión) → HTTP ${r.status} (esperado 401)` });
  } catch (e) {
    subs.push({ ok: false, label: `/billing/mock-confirm → ERROR ${e.message}` });
  }
  // API key inválida → 401.
  try {
    const r = await fetchT(API + "/public/v1/contacts", { headers: { authorization: "Bearer cnvk_invalid_smoke" } });
    subs.push({ ok: r.status === 401, label: `GET /public/v1/contacts (API key cnvk_ inválida) → HTTP ${r.status} (esperado 401)` });
  } catch (e) {
    subs.push({ ok: false, label: `/public/v1/contacts → ERROR ${e.message}` });
  }
  return rollup(subs);
}

// 10. Asistente de Conversia (OPT-IN, post-deploy): burbuja útil para una cuenta conversia y
//     ausente (404) para una cuenta de otra marca. Requiere credenciales QA por env para NO
//     mutar prod por defecto (sin ellas → SKIP). La marca se fija por el Origin (D8).
//     Env:  SMOKE_QA_EMAIL / SMOKE_QA_PASSWORD        (cuenta conversia QA del flujo documentado)
//           SMOKE_TUBOT_EMAIL / SMOKE_TUBOT_PASSWORD  (cuenta tubot; opcional — verifica el 404)
const QA = { email: process.env.SMOKE_QA_EMAIL, password: process.env.SMOKE_QA_PASSWORD };
const TB = { email: process.env.SMOKE_TUBOT_EMAIL, password: process.env.SMOKE_TUBOT_PASSWORD };
const CONVERSIA_ORIGIN = "https://app.conversia.cl";
const TUBOT_ORIGIN = "https://tubot.cl";

async function apiLogin(email, password, origin) {
  const r = await fetchT(API + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email, password }),
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, token: body?.token ?? null, body };
}

async function checkAssistant() {
  if (!QA.email && !TB.email) {
    return { status: "SKIP", detail: "Sin credenciales QA (SMOKE_QA_EMAIL/…). Verificación del asistente post-deploy omitida.", extra: null };
  }
  const subs = [];

  // Cuenta conversia: contexto 200 + respuesta útil (menciona ventanas/popup) a la pregunta del popup.
  if (QA.email && QA.password) {
    try {
      const login = await apiLogin(QA.email, QA.password, CONVERSIA_ORIGIN);
      if (!login.token) {
        subs.push({ ok: false, label: `QA conversia login → HTTP ${login.status} (¿credenciales?/${login.body?.message ?? ""})` });
      } else {
        const auth = { authorization: `Bearer ${login.token}` };
        const ctx = await fetchT(API + "/assistant/context", { headers: auth });
        subs.push({ ok: ctx.status === 200, label: `QA conversia /assistant/context → HTTP ${ctx.status} (esperado 200: la burbuja se muestra)` });
        const mr = await fetchT(API + "/assistant/message", {
          method: "POST",
          headers: { "content-type": "application/json", ...auth },
          body: JSON.stringify({ message: "Al conectar WhatsApp me dice que se bloqueó la ventana de Meta. ¿Qué hago?", route: "/canales" }),
        });
        const mbody = await mr.json().catch(() => ({}));
        const reply = String(mbody?.reply ?? "");
        const menciona = /ventana|emergente|popup|pop-up|bloque/i.test(reply);
        const esFallback = /problema para responder|reintenta|soporte/i.test(reply) && !menciona;
        subs.push({ ok: mr.status < 300 && reply.length > 0, label: `QA conversia /assistant/message → HTTP ${mr.status}, ${reply.length} chars` });
        // Calidad: útil (menciona ventanas) = PASS; fallback de IA caída = neutral (WARN, no rompe el gate).
        subs.push({ ok: menciona ? true : esFallback ? null : false, label: menciona ? `respuesta ESPECÍFICA sobre ventanas emergentes ✓` : esFallback ? `respuesta de respaldo (¿IA no configurada en prod? AI_PROVIDER/ANTHROPIC_API_KEY)` : `respuesta genérica (no menciona ventanas): "${reply.slice(0, 90)}…"` });
      }
    } catch (e) {
      subs.push({ ok: false, label: `QA conversia → ERROR ${e.message}` });
    }
  } else {
    subs.push({ ok: null, label: "SMOKE_QA_EMAIL/PASSWORD no provistos → no se verifica la cuenta conversia" });
  }

  // Cuenta tubot: el gate debe RECHAZAR el asistente (404 → la burbuja no aparece).
  if (TB.email && TB.password) {
    try {
      const login = await apiLogin(TB.email, TB.password, TUBOT_ORIGIN);
      if (!login.token) {
        subs.push({ ok: null, label: `tubot login → HTTP ${login.status} (informativo; no se pudo verificar el 404)` });
      } else {
        const ctx = await fetchT(API + "/assistant/context", { headers: { authorization: `Bearer ${login.token}` } });
        subs.push({ ok: ctx.status === 404, label: `tubot /assistant/context → HTTP ${ctx.status} (esperado 404: la burbuja NO se muestra)` });
      }
    } catch (e) {
      subs.push({ ok: false, label: `tubot → ERROR ${e.message}` });
    }
  } else {
    subs.push({ ok: null, label: "SMOKE_TUBOT_EMAIL/PASSWORD no provistos → no se verifica el 404 de marca ajena (informativo)" });
  }

  return rollup(subs);
}

// 11. Salud de los TOKENS de WhatsApp: /health/status expone `whatsappTokenOk`. Un token muerto
//     (Meta 190) hace fallar los ENVÍOS en silencio → el humo DEBE fallar. El body viene aun en
//     503 (status profundo). Si /health/status pide MONITOR_TOKEN y no lo tenemos → WARN.
async function checkWhatsappTokenHealth() {
  const headers = {};
  const mt = process.env.MONITOR_TOKEN || process.env.SMOKE_MONITOR_TOKEN;
  if (mt) headers["x-monitor-token"] = mt;
  let r;
  try {
    r = await fetchT(API + "/health/status", { headers });
  } catch (e) {
    return { status: "FAIL", detail: `/health/status → ERROR ${e.message}`, extra: null };
  }
  const body = await r.json().catch(() => null);
  if (r.status === 401) {
    return { status: "WARN", detail: "/health/status pide MONITOR_TOKEN (pásalo por env MONITOR_TOKEN) — no se pudo leer whatsappTokenOk.", extra: null };
  }
  if (!body || typeof body.whatsappTokenOk !== "boolean") {
    return { status: "WARN", detail: `/health/status no expone whatsappTokenOk (HTTP ${r.status}). ¿Deploy viejo?`, extra: null };
  }
  const subs = [
    { ok: body.whatsappTokenOk === true, label: `whatsappTokenOk = ${body.whatsappTokenOk} (${body.checks?.whatsappToken?.detail ?? "sin detalle"})` },
  ];
  // CONVI. Estuvo SIETE DÍAS contestando "estoy teniendo un problema para responder" a todo
  // el mundo (2 al 9-nov-2026) sin que nada lo notara: lo vio el dueño en la pantalla. Si el
  // deploy todavía no expone la bandera no se afirma nada (no inventamos un verde ni un rojo).
  if (typeof body.conviOk === "boolean") {
    subs.push({ ok: body.conviOk === true, label: `conviOk = ${body.conviOk} (${body.checks?.convi?.detail ?? "sin detalle"})` });
  }
  return rollup(subs);
}

/**
 * 12. ¿Lo que sirve producción es lo que hay en `main`?
 *
 * El 28-oct-2026 producción servía un commit de la mañana con TRECE ya en main —arreglos de
 * cobro incluidos— y nada lo decía: el workflow de deploy se saltaba el `railway up` por
 * falta de `RAILWAY_TOKEN` y terminaba en VERDE. Este punto es la segunda red: compara el
 * `sha` de `version.json` con el `main` del checkout.
 *
 * - FAIL si producción sirve un commit que NO está en `main` (nadie sabe qué está corriendo)
 *   o si `version.json` no se puede leer.
 * - WARN si está atrás, con cuántos commits y de cuándo es el build.
 *
 * Se pide con un parámetro anti-caché porque el HTML de este dominio lo cachea Cloudflare.
 */
async function checkDeployedSha() {
  const { execFileSync } = await import("node:child_process");
  const subs = [];
  let data;
  try {
    const r = await fetchT(`https://app.conversia.cl/version.json?t=${Date.now()}`, { cache: "no-store" });
    data = await r.json();
  } catch (e) {
    return { status: "FAIL", detail: `version.json → ERROR ${e.message}`, extra: null };
  }
  const sha = String(data?.sha ?? "");
  const builtAt = String(data?.builtAt ?? "");
  if (!/^[0-9a-f]{7,40}$/.test(sha)) {
    return { status: "FAIL", detail: `version.json sin sha utilizable: ${JSON.stringify(data)}`, extra: null };
  }
  const dias = builtAt ? Math.floor((Date.now() - new Date(builtAt).getTime()) / 86_400_000) : null;

  subs.push({ ok: true, label: `producción sirve ${sha.slice(0, 8)}${builtAt ? ` (build de ${builtAt}${dias != null ? `, hace ${dias} día(s)` : ""})` : ""}` });

  // "No hay git acá" y "ese commit no está en main" son cosas DISTINTAS y no pueden dar el
  // mismo resultado: la primera es correr el script fuera del repo (normal, no es un fallo)
  // y la segunda es producción corriendo código que nadie puede revisar.
  const hayRepo = (() => {
    try {
      execFileSync("git", ["rev-parse", "--git-dir"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  if (!hayRepo) {
    return {
      status: "WARN",
      detail: subs.map((s) => `· ${s.label}`).join("\n    ") + "\n    ! sin repo git acá: no se pudo comparar con main",
      extra: { sha, builtAt },
    };
  }

  let detras = null;
  try {
    execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" });
    execFileSync("git", ["merge-base", "--is-ancestor", sha, "HEAD"], { stdio: "ignore" });
    detras = Number(execFileSync("git", ["rev-list", "--count", `${sha}..HEAD`]).toString().trim());
  } catch {
    subs.push({ ok: false, label: `el commit ${sha.slice(0, 8)} NO está en esta rama: producción corre código que nadie puede revisar` });
    return rollup(subs);
  }
  if (detras > 0) {
    return {
      status: "WARN",
      detail:
        subs.map((s) => `· ${s.label}`).join("\n    ") +
        `\n    ! main tiene ${detras} commit(s) que producción NO sirve → falta desplegar (railway up --service conversia-web --ci)`,
      extra: { sha, builtAt, detras },
    };
  }
  subs.push({ ok: true, label: "al día con main" });
  return rollup(subs);
}

// ───────────────────────────── Runner ─────────────────────────────

/**
 * 13. «Continuar con Google» funciona donde se muestra.
 *
 * El botón lo dibuja Google, y Google solo lo sirve en un dominio que esté en los «Orígenes
 * autorizados de JavaScript» de esa app. Si no está, queda un botón que abre la pantalla de
 * Google y termina en error, y nada de nuestro lado lo nota. El 5-dic-2026 la app de siempre (la
 * de TuBot) aceptaba tubot.cl, www.tubot.cl y app.tubot.cl, y rechazaba los tres de Conversia.
 *
 * Son DOS mitades, y las dos tienen que estar:
 * 1. Que el navegador le DIGA a Google de qué dominio viene. Lo decide la `Referrer-Policy` de la
 *    página: con `no-referrer` Chrome pide el botón sin `Referer` y Google contesta 400 «The given
 *    origin is not allowed». Así estuvieron los logins de TuBot y de Conversia hasta el
 *    5-dic-2026, y esta revisión daba VERDE porque la segunda mitad pone el `Referer` a mano.
 * 2. Que Google ACEPTE ese dominio: qué app entrega la API a ese login, y el botón pedido a Google
 *    con ese login de `Referer` (200 = lo sirve; 403 = dominio no autorizado). Google contesta 403
 *    a TODO pedido que no parezca un navegador (con «node» de User-Agent, hasta tubot.cl daba
 *    403), por eso va el de Chrome. Y tubot.cl es el CONTROL: si ahí tampoco da 200, lo que falla
 *    es la pregunta y no se afirma nada (WARN).
 * Un login sin app no muestra el botón: no se afirma nada.
 */
const GOOGLE_LOGINS = [
  { login: "https://app.conversia.cl/login", origen: "https://app.conversia.cl", consulta: "" },
  { login: "https://app.conversia.cl/admin/login", origen: "https://app.conversia.cl", consulta: "?para=consola" },
  { login: "https://tubot.cl/login", origen: "https://tubot.cl", consulta: "", control: true },
];
const UA_NAVEGADOR = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function checkGoogleLogin() {
  const subs = [];
  let controlOk = false;
  for (const { login, origen, consulta, control } of GOOGLE_LOGINS) {
    const r = await fetchT(`${API}/auth/google-config${consulta}`, { headers: { Origin: origen } });
    const clientId = r.ok ? (await r.json().catch(() => null))?.clientId : undefined;
    if (typeof clientId !== "string") {
      subs.push({ ok: false, label: `${login}: /auth/google-config → HTTP ${r.status}` });
      continue;
    }
    if (!clientId) {
      subs.push({ ok: null, label: `${login}: sin app de Google (no muestra el botón)` });
      continue;
    }
    // 1. ¿El navegador dirá de qué dominio viene? Sin cabecera rige el default del navegador
    //    (`strict-origin-when-cross-origin`), que sí lo dice.
    const pagina = await fetchT(`${login}?nc=${Date.now()}`, { redirect: "manual" });
    const politica = (pagina.headers.get("referrer-policy") ?? "").toLowerCase();
    const callaElDominio = ["no-referrer", "same-origin"].includes(politica.split(",").pop().trim());
    subs.push({
      ok: !callaElDominio,
      label: callaElDominio
        ? `${login}: Referrer-Policy «${politica}» → el navegador NO le dice a Google de qué dominio viene: Google contesta 400 y el botón no abre nada`
        : `${login}: Referrer-Policy «${politica || "(default del navegador)"}» → le dice a Google de qué dominio viene`,
    });
    // 2. ¿Google acepta ese dominio para esa app?
    const q = new URLSearchParams({ theme: "outline", size: "large", width: "320", text: "continue_with", ux_mode: "popup", client_id: clientId, iframe_id: "smoke" });
    const g = await fetchT(`https://accounts.google.com/gsi/button?${q}`, { headers: { Referer: login, "User-Agent": UA_NAVEGADOR } });
    if (control) controlOk = g.status === 200;
    subs.push({
      ok: g.status === 200,
      label:
        g.status === 200
          ? `${login}: Google sirve el botón`
          : `${login}: Google responde ${g.status} → ${origen} NO está en los orígenes autorizados de la app ${clientId.slice(0, 12)}… (Google Cloud → Credenciales)`,
    });
  }
  if (!controlOk) {
    const { detail } = rollup(subs);
    return { status: "WARN", detail: `El control (tubot.cl) no dio 200: Google no contestó como a un navegador y no se puede afirmar nada.\n    ${detail}`, extra: { subs } };
  }
  return rollup(subs);
}

async function main() {
  const startedAt = new Date();
  console.log(C.bold(`\n🔎 QA de Producción — smoke-prod  (${startedAt.toISOString()})`));
  console.log(C.gray(`   API=${API}  |  SOLO LECTURA\n`));

  await runCheck("1-domains", "Dominios arriba + API /health (200 + TLS)", checkDomainsUp);
  await runCheck("2-bundle", "Bundle sin localhost + con URL pública de la API", checkBundleNoLocal);
  await runCheck("3-cors", "CORS por dominio (Conversia + TuBot + control negativo)", checkCors);
  await runCheck("4-public", "Endpoints públicos del funnel", checkPublicEndpoints);
  await runCheck("5-headers", "Cabeceras (CSP/connect-src, Cache-Control, immutable, HSTS)", checkHeaders);
  await runCheck("6-cache", "Caché/versión (chunks existen + mismo build entre dominios)", checkCacheVersion);
  await runCheck("7-links", "Enlaces internos de la landing (sin 404)", checkInternalLinks);
  await runCheck("8-console", "Consola limpia (navegador headless)", checkConsoleClean);
  await runCheck("9-security", "Seguridad de borde (rechazos esperados, no destructivo)", checkSecurityEdges);
  await runCheck("10-assistant", "Asistente: burbuja útil en conversia + 404 en marca ajena (opt-in QA)", checkAssistant);
  await runCheck("11-wa-token", "Salud de tokens de WhatsApp (whatsappTokenOk en /health/status)", checkWhatsappTokenHealth);
  await runCheck("12-despliegue", "Lo que sirve producción es lo que hay en main (version.json)", checkDeployedSha);
  await runCheck("13-google", "«Continuar con Google»: Google acepta cada login que muestra el botón", checkGoogleLogin);

  // Resumen legible.
  const icon = { PASS: C.green("PASS"), FAIL: C.red("FAIL"), WARN: C.yellow("WARN"), SKIP: C.gray("SKIP") };
  console.log(C.bold("Resultados por punto:\n"));
  for (const r of results) {
    console.log(`  [${icon[r.status] ?? r.status}] ${C.cyan(r.id)}  ${r.title}  ${C.gray(`(${r.ms}ms)`)}`);
    if (r.detail) console.log(`    ${r.detail.split("\n").join("\n    ")}`);
    console.log("");
  }

  const counts = results.reduce((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {});
  const anyFail = (counts.FAIL ?? 0) > 0;
  console.log(C.bold("Resumen: ") + `${C.green((counts.PASS ?? 0) + " PASS")} · ${C.red((counts.FAIL ?? 0) + " FAIL")} · ${C.yellow((counts.WARN ?? 0) + " WARN")} · ${C.gray((counts.SKIP ?? 0) + " SKIP")}`);

  // Salida JSON.
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const outDir = join(__dirname, "out");
  await mkdir(outDir, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  const outPath = join(outDir, `smoke-prod-${stamp}.json`);
  const payload = {
    tool: "smoke-prod",
    api: API,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    summary: { pass: counts.PASS ?? 0, fail: counts.FAIL ?? 0, warn: counts.WARN ?? 0, skip: counts.SKIP ?? 0, ok: !anyFail },
    results,
  };
  await writeFile(outPath, JSON.stringify(payload, null, 2), "utf-8");
  console.log(C.gray(`\nJSON → ${outPath}`));

  process.exit(anyFail ? 1 : 0);
}

main().catch((e) => {
  console.error(C.red(`Error fatal de la suite: ${e.stack || e.message}`));
  process.exit(2);
});
