#!/usr/bin/env node
/**
 * PRUEBAS DE CARGA DEL VIGILANTE (ADR-26, dic-2026) — una «ola» por etapa (V1 métricas y pantalla,
 * V2 juez, V3 canarios, V4 autocorrección). Mismo estilo que `prelanzamiento.mjs`:
 * `CHECK(cond, severidad, id, detalle, esperado)`.
 *
 *   bash tools/sim/up.sh                     # stack de simulación (mock IA/WhatsApp, Postgres 5433)
 *   node tools/sim/vigilante.mjs v1          # una ola
 *   bash tools/sim/vigilante-en-red.sh v1    # la misma, DENTRO de la red del stack (mide la API y
 *                                            # no el proxy de puertos de Docker Desktop en Windows)
 *
 * SOLO contra el stack de simulación: aborta si la API no es local o si la base no es
 * `conversia_sim`. Nunca producción.
 *
 * Lee la base con `psql` dentro del contenedor de Postgres del stack y Redis con `redis-cli` dentro
 * del suyo (no hace falta tenerlos en el host). El informe queda en
 * `tools/sim/out/vigilante-resultados.json`; el proceso sale con 1 si falló un CRITICO o un ALTO.
 */
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AQUI = dirname(fileURLToPath(import.meta.url));
const API = process.env.SIM_API ?? "http://127.0.0.1:4000";
const EN_RED = process.env.SIM_EN_RED === "1"; // corriendo dentro de la red del stack
const WEB = process.env.SIM_WEB ?? (EN_RED ? "http://conversia-web:3002" : "http://127.0.0.1:3002");
const PG_CONTAINER = process.env.SIM_PG_CONTAINER ?? "conversia-sim-postgres";
const REDIS_CONTAINER = process.env.SIM_REDIS_CONTAINER ?? "conversia-sim-redis";
const PG_DB = process.env.SIM_PG_DB ?? "conversia_sim";
const MOCK_TOKEN = process.env.MOCK_INBOUND_TOKEN ?? "dev-mock-inbound-token";
const OUT_DIR = process.env.SIM_OUT ?? join(AQUI, "out");
mkdirSync(OUT_DIR, { recursive: true });

// ───────────────────────── resultados ─────────────────────────
const resultados = []; // { ola, ok, sev, id, detalle, esperado }
const medidas = {}; // por ola: lo que se midió, para el informe
let olaActual = "-";
const SEV_QUE_FALLA = new Set(["CRITICO", "ALTO"]);
function CHECK(cond, sev, id, detalle, esperado) {
  const ok = !!cond;
  resultados.push({ ola: olaActual, ok, sev, id, detalle: String(detalle), esperado: String(esperado) });
  console.log(`  ${ok ? "PASS" : `[${sev}] FALLA`} · ${id} — ${detalle}${ok ? "" : ` (esperado: ${esperado})`}`);
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const p95 = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)];
};
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
const sqlIn = (ids) => `(${ids.map(sqlStr).join(",") || "NULL"})`;
const HORA_MS = 3_600_000;
const inicioDeHora = (d) => new Date(Math.floor(d.getTime() / HORA_MS) * HORA_MS);

// ───────────────────────── base y redis del stack ─────────────────────────
function psql(sql) {
  const usarHost = process.env.SIM_PSQL ?? (EN_RED ? "psql" : null);
  const args = usarHost
    ? ["-h", process.env.SIM_PG_HOST ?? (EN_RED ? "postgres" : "localhost"), "-p", process.env.SIM_PG_PORT ?? (EN_RED ? "5432" : "5433"), "-U", "postgres", "-d", PG_DB, "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"]
    : ["exec", "-i", PG_CONTAINER, "psql", "-U", "postgres", "-d", PG_DB, "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"];
  try {
    return execFileSync(usarHost ? usarHost : "docker", args, { input: sql, encoding: "utf8", env: { ...process.env, PGPASSWORD: process.env.SIM_PG_PASSWORD ?? "postgres" }, maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch (e) {
    throw new Error(`psql falló: ${sql.slice(0, 120)} → ${String(e.stderr || e.message).slice(0, 300)}`);
  }
}
const psqlNum = (sql) => Number(psql(sql) || 0);
const psqlFilas = (sql) => psql(sql).split("\n").filter(Boolean).map((l) => l.split("|"));
function redis(...args) {
  const usarHost = process.env.SIM_REDIS_CLI ?? (EN_RED ? "redis-cli" : null);
  const red = EN_RED ? ["-h", process.env.SIM_REDIS_HOST ?? "redis"] : [];
  try {
    return execFileSync(usarHost ? usarHost : "docker", usarHost ? [...red, ...args] : ["exec", "-i", REDIS_CONTAINER, "redis-cli", ...args], { encoding: "utf8" }).trim();
  } catch (e) {
    return `ERR:${String(e.message).slice(0, 120)}`;
  }
}
/** Borra los contadores de antiabuso del registro/login (una sola IP da de alta decenas de cuentas). */
function limpiarRateLimits() {
  const borrar = (cli) => `${cli} --scan --pattern 'rl:*' | xargs -r ${cli} del >/dev/null`;
  try {
    if (EN_RED) execFileSync("sh", ["-c", borrar(`redis-cli -h ${process.env.SIM_REDIS_HOST ?? "redis"}`)], { encoding: "utf8" });
    else if (!process.env.SIM_REDIS_CLI) execFileSync("docker", ["exec", "-i", REDIS_CONTAINER, "sh", "-c", borrar("redis-cli")], { encoding: "utf8" });
  } catch {
    /* sin rate limits que borrar */
  }
}

// ───────────────────────── http ─────────────────────────
let ORIGIN = process.env.SIM_ORIGIN_CV ?? null;
async function http(method, path, { token, origin = ORIGIN, body, headers = {}, base = API } = {}) {
  for (let a = 1; ; a++) {
    try {
      const t0 = Date.now();
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(origin ? { Origin: origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
      });
      const texto = await res.text();
      const ms = Date.now() - t0;
      let data = null;
      try {
        data = JSON.parse(texto);
      } catch {
        data = texto;
      }
      return { status: res.status, data, ms };
    } catch (e) {
      // Un corte del port-proxy de Windows NO es un rechazo de la API: se reintenta.
      if (a >= 4) return { status: 599, data: String(e.cause?.code ?? e.message), ms: 0 };
      await sleep(700 * a);
    }
  }
}

function inboundPayload(slug, phone, text, wamid) {
  return {
    object: "whatsapp_business_account",
    entry: [{ id: "0", changes: [{ field: "messages", value: {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "56900000000", phone_number_id: `mock:${slug}` },
      contacts: [{ profile: { name: `Cliente ${phone.slice(-4)}` }, wa_id: phone }],
      messages: [{ from: phone, id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
    } }] }],
  };
}
async function inbound(slug, phone, text, wamid) {
  const r = await http("POST", "/webhooks/whatsapp", { origin: null, body: inboundPayload(slug, phone, text, wamid), headers: { "x-conversia-mock-token": MOCK_TOKEN } });
  return r.status;
}

/** Espera a que la cuenta deje de moverse (`sql` devuelve un número que crece mientras hay trabajo). */
async function esperarQuieto(sql, { maxMs = 240_000, estable = 4, cadaMs = 2500, etiqueta = "" } = {}) {
  let prev = -1;
  let quieto = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const n = psqlNum(sql);
    if (n === prev) {
      if (++quieto >= estable) break;
    } else quieto = 0;
    prev = n;
    await sleep(cadaMs);
  }
  console.log(`  quieto(${etiqueta}): ${prev} en ${((Date.now() - t0) / 1000) | 0}s`);
  return prev;
}

// ───────────────────────── puerta de seguridad ─────────────────────────
async function puertaDeSeguridad() {
  const host = new URL(API).hostname;
  if (!["127.0.0.1", "localhost", "api", "::1"].includes(host)) {
    throw new Error(`SIM_API=${API} no es el stack local. Estas pruebas corren SOLO contra la simulación.`);
  }
  const db = psql("SELECT current_database();");
  if (db !== PG_DB || !/sim/.test(db)) throw new Error(`la base es «${db}», no la de simulación. ABORTO.`);
  const salud = await http("GET", "/health", { origin: null });
  if (salud.status !== 200) throw new Error(`la API del stack no responde (/health → ${salud.status}). ¿Corriste bash tools/sim/up.sh?`);
  if (psqlNum("SELECT count(*) FROM information_schema.tables WHERE table_name = 'ops_metrics_hourly';") !== 1) {
    throw new Error("el stack no tiene la tabla `ops_metrics_hourly`: la imagen es de antes del vigilante. Reconstruye (docker compose build) y levanta con base limpia.");
  }
  console.log(`  stack: API ${API} · base ${db}`);
}

/** Qué Origin registra cuentas de marca Conversia en este stack (ver `prelanzamiento.mjs`). */
async function detectarOrigen() {
  if (ORIGIN) return ORIGIN;
  for (const cand of ["https://app.conversia.cl", "http://localhost:3002"]) {
    limpiarRateLimits();
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const r = await http("POST", "/auth/register", { origin: cand, body: datosDeRegistro(`sonda-${stamp}`, "generico") });
    if (r.status < 300 && r.data?.organizationId) {
      const brand = psql(`SELECT brand FROM organizations WHERE id=${sqlStr(r.data.organizationId)};`);
      if (brand === "conversia") {
        ORIGIN = cand;
        console.log(`  origen de la marca Conversia en este stack: ${cand}`);
        return cand;
      }
    }
  }
  throw new Error("ningún Origin registra cuentas de marca Conversia en este stack (revisa WEB_URL_CONVERSIA en .env.sim)");
}

function datosDeRegistro(etiqueta, vertical = "barberia") {
  return {
    email: `${etiqueta}@vigilante.sim.test`,
    password: `Vigila-${etiqueta.slice(-6)}-A1x!`,
    name: `Dueño ${etiqueta}`,
    organizationName: `VIG ${etiqueta}`,
    country: "CL",
    vertical,
    phone: "+56912345678",
    whatsappConsent: true,
  };
}

/** Org de marca Conversia con su asistente publicado y un canal MOCK (ver `prelanzamiento.mjs`). */
async function crearOrg(etiqueta, vertical = "barberia") {
  limpiarRateLimits();
  const r = await http("POST", "/auth/register", { body: datosDeRegistro(etiqueta, vertical) });
  if (r.status >= 300 || !r.data?.token) throw new Error(`registro ${etiqueta}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  const orgId = r.data.organizationId;
  const token = r.data.token;
  const slug = psql(`SELECT slug FROM organizations WHERE id=${sqlStr(orgId)};`);
  psql(`UPDATE agent_versions SET status='PUBLISHED', published_at=now() WHERE id=(SELECT v.id FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE a.organization_id=${sqlStr(orgId)} AND a.deleted_at IS NULL ORDER BY v.created_at ASC LIMIT 1);`);
  psql(`UPDATE agents SET active=true, current_version_id=(SELECT v.id FROM agent_versions v WHERE v.agent_id=agents.id AND v.status='PUBLISHED' ORDER BY v.created_at ASC LIMIT 1) WHERE organization_id=${sqlStr(orgId)} AND deleted_at IS NULL AND current_version_id IS NULL;`);
  const agentId = psql(`SELECT id FROM agents WHERE organization_id=${sqlStr(orgId)} AND deleted_at IS NULL AND current_version_id IS NOT NULL ORDER BY created_at ASC LIMIT 1;`);
  if (!agentId) throw new Error(`org ${slug}: sin agente publicado`);
  const ch = await http("POST", "/channels", { token, body: { type: "MOCK", name: `Canal ${etiqueta}`, defaultAgentId: agentId } });
  if (ch.status >= 300) throw new Error(`org ${slug}: no se pudo crear el canal MOCK (HTTP ${ch.status} ${JSON.stringify(ch.data).slice(0, 160)})`);
  return { etiqueta, orgId, slug, token, agentId };
}

// TOTP (RFC 6238, SHA-1, 6 dígitos, 30 s) — el mismo que valida `apps/api/src/platform/totp.ts`.
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf) {
  let bits = 0, valor = 0, out = "";
  for (const b of buf) {
    valor = (valor << 8) | b;
    bits += 8;
    while (bits >= 5) { out += B32[(valor >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(valor << (5 - bits)) & 31];
  return out;
}
function desdeBase32(s) {
  let bits = 0, valor = 0;
  const out = [];
  for (const ch of s) {
    valor = (valor << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { out.push((valor >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function codigoTotp(secreto) {
  const contador = Buffer.alloc(8);
  contador.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const h = createHmac("sha1", desdeBase32(secreto)).update(contador).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}

/** Login del super admin de Conversia, con un 2FA nuevo en cada corrida (ver `prelanzamiento.mjs`). */
async function loginSuperAdmin() {
  const envSim = readFileSync(join(AQUI, ".env.sim"), "utf8");
  const pass = /^PLATFORM_ADMIN_PASSWORD=(.*)$/m.exec(envSim)?.[1]?.trim();
  if (!pass) throw new Error("no encontré PLATFORM_ADMIN_PASSWORD en tools/sim/.env.sim");
  const email = process.env.PLATFORM_ADMIN_EMAIL ?? "superadmin@conversia.local";
  psql(
    `INSERT INTO platform_admins (id, email, brand, name, password_hash, role, created_at, updated_at)
     SELECT 'pa_vigilante_conversia', email, 'conversia', name, password_hash, 'owner', now(), now()
       FROM platform_admins WHERE email=${sqlStr(email)} AND brand='tubot'
     ON CONFLICT (email, brand) DO NOTHING;`,
  );
  const secreto = base32(randomBytes(20));
  psql(`UPDATE platform_admins SET mfa_secret=${sqlStr(secreto)}, mfa_enabled_at=now() WHERE email=${sqlStr(email)} AND brand='conversia';`);
  limpiarRateLimits();
  const r = await http("POST", "/platform/auth/login", { body: { email, password: pass, code: codigoTotp(secreto) } });
  if (r.status >= 300 || !r.data?.token) throw new Error(`login super admin: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
  return r.data.token;
}

/** Espera una pasada de la consolidación que haya EMPEZADO después de `desde` (corre cada 5 min). */
async function esperarConsolidacion(desde, maxMs = 7 * 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    let u = null;
    try {
      u = JSON.parse(redis("GET", "conversia:ops-metrics:ultima"));
    } catch {
      u = null;
    }
    if (u?.ts && u.ts - (u.ms ?? 0) > desde) return u;
    await sleep(5000);
  }
  return null;
}

// ═════════════════════════ V1 — métricas por hora y pantalla única ═════════════════════════
/**
 * 20 orgs; 2.000 mensajes repartidos parejo en 10 minutos (10 contactos por org, cada uno escribe
 * cada ~2 min). Cuando el worker termina y la consolidación corre:
 *   - la tabla tiene, por org, EXACTAMENTE los entrantes que aceptó el webhook (±0);
 *   - cada número de la tabla coincide con contar en `messages` (bot, humano, fallidos);
 *   - la fila de plataforma suma las de las orgs y trae los contadores de Redis tal cual;
 *   - una org sin tráfico no tiene fila;
 *   - la pantalla (`GET /platform/vigilante` y la página) responde en menos de 1,5 s.
 */
async function v1() {
  console.log("\n== V1 — métricas por hora: la tabla cuadra con lo que llegó, y la pantalla responde rápido ==");
  const N_ORGS = Number(process.env.V1_ORGS ?? 20);
  const N_MSG = Number(process.env.V1_MENSAJES ?? 2000);
  const MINUTOS = Number(process.env.V1_MINUTOS ?? 10);
  const CONTACTOS = Number(process.env.V1_CONTACTOS ?? 10);
  const stamp = Date.now().toString(36);
  const nonce = String(Date.now()).slice(-4); // contactos nuevos en cada corrida

  const orgs = [];
  for (let k = 0; k < N_ORGS; k++) orgs.push(await crearOrg(`v1-${stamp}-${k}`, ["barberia", "dental", "estetica", "generico"][k % 4]));
  const ids = orgs.map((o) => o.orgId);
  CHECK(orgs.length === N_ORGS, "CRITICO", "v1-orgs", `${orgs.length} orgs con asistente publicado y canal mock`, N_ORGS);

  const inicio = new Date();
  const aceptados = new Map(ids.map((id) => [id, 0]));
  const rechazos = [];
  const intervalo = (MINUTOS * 60_000) / N_MSG;
  const t0 = Date.now();
  const enVuelo = [];
  console.log(`  enviando ${N_MSG} mensajes en ${MINUTOS} min (uno cada ${Math.round(intervalo)} ms) a ${N_ORGS} orgs…`);
  for (let k = 0; k < N_MSG; k++) {
    const espera = t0 + k * intervalo - Date.now();
    if (espera > 0) await sleep(espera);
    const i = k % N_ORGS;
    const o = orgs[i];
    const contacto = Math.floor(k / N_ORGS) % CONTACTOS;
    const phone = `569${nonce}${String(i).padStart(2, "0")}${String(contacto).padStart(3, "0")}`;
    enVuelo.push(
      inbound(o.slug, phone, `Hola, consulta número ${k}`, `wamid.vig1.${stamp}.${k}`).then((st) => {
        if (st >= 200 && st < 300) aceptados.set(o.orgId, aceptados.get(o.orgId) + 1);
        else rechazos.push(st);
      }),
    );
    if (k > 0 && k % 500 === 0) console.log(`    ${k}/${N_MSG} enviados (${((Date.now() - t0) / 60_000).toFixed(1)} min)`);
  }
  await Promise.all(enVuelo);
  const totalAceptados = [...aceptados.values()].reduce((a, b) => a + b, 0);
  CHECK(totalAceptados === N_MSG, "CRITICO", "v1-webhook-acepta-todo", `${totalAceptados}/${N_MSG} aceptados en ${((Date.now() - t0) / 60_000).toFixed(1)} min${rechazos.length ? ` · rechazos ${JSON.stringify(rechazos.slice(0, 5))}` : ""}`, `${N_MSG}`);

  await esperarQuieto(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)};`, { etiqueta: "mensajes de las orgs de V1", maxMs: 15 * 60_000, estable: 6 });
  const quieto = Date.now();
  console.log("  esperando la siguiente consolidación del worker (corre cada 5 min)…");
  const pasada = await esperarConsolidacion(quieto - 5_000);
  CHECK(pasada !== null, "CRITICO", "v1-consolida-sola", pasada ? `pasada de ${pasada.ms} ms sobre ${pasada.horas.map((h) => h.slice(11, 16)).join(" y ")} UTC` : "ninguna pasada en 7 min", "una pasada del worker cada 5 min");

  // Ventana: de la hora en que empezó el envío a la hora en curso.
  const h0 = inicioDeHora(inicio);
  const h1 = inicioDeHora(new Date());
  const horasDeLaVentana = Math.round((h1.getTime() - h0.getTime()) / HORA_MS) + 1;
  const hasta = new Date(h1.getTime() + HORA_MS);
  const rango = `>= ${sqlStr(h0.toISOString())} AND created_at < ${sqlStr(hasta.toISOString())}`;
  CHECK(horasDeLaVentana <= 2, "MEDIO", "v1-ventana", `${horasDeLaVentana} hora(s): ${h0.toISOString().slice(11, 16)}–${hasta.toISOString().slice(11, 16)} UTC`, "≤ 2 (la consolidación cierra la anterior y la en curso)");

  const enTabla = new Map(
    psqlFilas(
      `SELECT organization_id, sum(inbound), sum(bot_replied), sum(human_replied), sum(send_failed), count(*) FILTER (WHERE p50_reply_ms > 0)
         FROM ops_metrics_hourly WHERE organization_id IN ${sqlIn(ids)} AND hour >= ${sqlStr(h0.toISOString())} AND hour <= ${sqlStr(h1.toISOString())}
        GROUP BY organization_id;`,
    ).map(([org, ...v]) => [org, v.map(Number)]),
  );
  const enBase = new Map(
    psqlFilas(
      `SELECT organization_id,
              count(*) FILTER (WHERE direction = 'INBOUND'),
              count(*) FILTER (WHERE direction = 'OUTBOUND' AND author_type = 'AGENT' AND visibility = 'PUBLIC' AND status <> 'SUGGESTED'),
              count(*) FILTER (WHERE direction = 'OUTBOUND' AND author_type = 'USER' AND visibility = 'PUBLIC'),
              count(*) FILTER (WHERE direction = 'OUTBOUND' AND status = 'FAILED')
         FROM messages WHERE organization_id IN ${sqlIn(ids)} AND created_at ${rango}
        GROUP BY organization_id;`,
    ).map(([org, ...v]) => [org, v.map(Number)]),
  );

  const descuadreEntrantes = orgs.filter((o) => (enTabla.get(o.orgId)?.[0] ?? 0) !== aceptados.get(o.orgId));
  CHECK(
    descuadreEntrantes.length === 0,
    "CRITICO",
    "v1-entrantes-cuadran-con-lo-que-llego",
    descuadreEntrantes.length === 0
      ? `las ${N_ORGS} orgs: tabla = aceptados por el webhook (${totalAceptados} en total)`
      : descuadreEntrantes.slice(0, 4).map((o) => `${o.slug}: tabla ${enTabla.get(o.orgId)?.[0] ?? 0} vs ${aceptados.get(o.orgId)}`).join(" · "),
    "±0 por org",
  );
  const nombres = ["entrantes", "bot", "humano", "fallidos"];
  const descuadres = [];
  for (const o of orgs) {
    const t = enTabla.get(o.orgId) ?? [0, 0, 0, 0];
    const b = enBase.get(o.orgId) ?? [0, 0, 0, 0];
    for (let j = 0; j < 4; j++) if (t[j] !== b[j]) descuadres.push(`${o.slug} ${nombres[j]}: tabla ${t[j]} vs base ${b[j]}`);
  }
  CHECK(descuadres.length === 0, "CRITICO", "v1-tabla-igual-a-la-base", descuadres.length ? descuadres.slice(0, 4).join(" · ") : "entrantes, bot, humano y fallidos: iguales en las 20 orgs", "±0 en cada número");
  const bot = [...enTabla.values()].reduce((a, v) => a + v[1], 0);
  CHECK(bot > 0, "ALTO", "v1-el-bot-respondio", `${bot} respuestas del bot en la tabla`, "> 0 (si el bot no respondió, la mediana y las respuestas no prueban nada)");
  const conMediana = orgs.filter((o) => (enTabla.get(o.orgId)?.[4] ?? 0) > 0).length;
  const conRespuestas = orgs.filter((o) => (enTabla.get(o.orgId)?.[1] ?? 0) > 0).length;
  CHECK(conMediana === conRespuestas, "MEDIO", "v1-mediana-de-respuesta", `${conMediana} de ${conRespuestas} orgs con respuestas tienen mediana`, "todas");

  // La fila de plataforma: suma de las orgs de la hora y los contadores de Redis tal cual.
  const plataforma = psqlFilas(
    `SELECT p.hour, p.inbound, coalesce((SELECT sum(o.inbound) FROM ops_metrics_hourly o WHERE o.hour = p.hour AND o.organization_id IS NOT NULL), 0), p.api_5xx, p.jobs_failed
       FROM ops_metrics_hourly p WHERE p.organization_id IS NULL AND p.hour >= ${sqlStr(h0.toISOString())} AND p.hour <= ${sqlStr(h1.toISOString())} ORDER BY p.hour;`,
  );
  const malas = [];
  for (const [hour, inb, sumaOrgs, api5xx, jobs] of plataforma) {
    const sello = new Date(hour.replace(" ", "T") + "Z").toISOString().slice(0, 13);
    const r5xx = Number(redis("GET", `conversia:api:5xx:${sello}`)) || 0;
    const rJobs = redis("HVALS", `conversia:jobs:failed:${sello}`).split("\n").filter(Boolean).reduce((a, v) => a + (Number(v) || 0), 0);
    if (Number(inb) !== Number(sumaOrgs)) malas.push(`${sello}: plataforma ${inb} vs orgs ${sumaOrgs}`);
    if (Number(api5xx) !== r5xx) malas.push(`${sello}: 5xx ${api5xx} vs redis ${r5xx}`);
    if (Number(jobs) !== rJobs) malas.push(`${sello}: jobs ${jobs} vs redis ${rJobs}`);
  }
  CHECK(plataforma.length === horasDeLaVentana && malas.length === 0, "CRITICO", "v1-fila-de-plataforma", malas.length ? malas.join(" · ") : `${plataforma.length} fila(s) de plataforma: suman las orgs y traen los contadores de Redis`, `una por hora (${horasDeLaVentana}), cuadrada`);
  // Desde V3 el canario por tenant marca su hora aunque el tenant no tenga tráfico (canary_ok): esas
  // filas no son «de ceros», llevan el resultado del canario.
  const quietas = psqlNum(`SELECT count(*) FROM ops_metrics_hourly WHERE organization_id IS NOT NULL AND inbound + bot_replied + human_replied + send_failed = 0 AND ai_cost_usd = 0 AND canary_ok IS NULL;`);
  CHECK(quietas === 0, "MEDIO", "v1-sin-filas-de-ceros", `${quietas} filas de orgs sin tráfico`, "0 (una org sin tráfico no tiene fila de métricas)");

  // La pantalla: la API, 20 lecturas seguidas y 20 de a 5, y la página.
  const token = await loginSuperAdmin();
  const lat = [];
  let ultima = null;
  let tsUltima = 0;
  for (let k = 0; k < 20; k++) {
    const r = await http("GET", "/platform/vigilante", { token });
    if (r.status === 200) [ultima, tsUltima] = [r.data, Date.now()];
    lat.push(r.status === 200 ? r.ms : 99_999);
  }
  for (let k = 0; k < 4; k++) {
    const rs = await Promise.all(Array.from({ length: 5 }, () => http("GET", "/platform/vigilante", { token })));
    for (const r of rs) lat.push(r.status === 200 ? r.ms : 99_999);
  }
  const p = p95(lat);
  CHECK(p !== null && p < 1500, "ALTO", "v1-pantalla-responde-rapido", `GET /platform/vigilante p95 ${p} ms (máx ${Math.max(...lat)} ms, ${lat.length} lecturas)`, "< 1.500 ms");
  // La tabla por tenant son los 25 con más entrantes en 24 h. Cada corrida de v1 deja 20 orgs con los
  // mismos 100 entrantes, así que con corridas anteriores en el día las de ESTA pueden quedar fuera por
  // empate: lo que se exige es que cada fila diga lo que dice la tabla horaria, que vaya ordenada, que
  // las de V1 visibles traigan lo aceptado y que una de V1 falte solo si la tabla está llena con
  // tenants de igual o más tráfico.
  const porTenant = ultima?.metricas?.porTenant ?? [];
  const desdeVista = new Date(inicioDeHora(new Date(tsUltima)).getTime() - 23 * HORA_MS);
  const deLaTabla = new Map(
    porTenant.length
      ? psqlFilas(`SELECT organization_id, sum(inbound) FROM ops_metrics_hourly WHERE organization_id IN ${sqlIn(porTenant.map((t) => t.organizationId))} AND hour >= ${sqlStr(desdeVista.toISOString())} GROUP BY 1;`).map(([o, n]) => [o, Number(n)])
      : [],
  );
  const distintas = porTenant.filter((t) => t.inbound !== deLaTabla.get(t.organizationId));
  const ordenada = porTenant.every((t, i) => i === 0 || porTenant[i - 1].inbound >= t.inbound);
  const vistos = porTenant.filter((t) => aceptados.has(t.organizationId));
  const malVistos = vistos.filter((t) => t.inbound !== aceptados.get(t.organizationId));
  const piso = porTenant.length ? porTenant[porTenant.length - 1].inbound : 0;
  const faltanSinRazon = [...aceptados].filter(([org, n]) => !vistos.some((t) => t.organizationId === org) && (porTenant.length < 25 || n > piso));
  CHECK(
    ultima && ultima.salud?.length >= 8 && ultima.consolidacion?.semaforo === "verde" && porTenant.length > 0 && distintas.length === 0 && ordenada && malVistos.length === 0 && faltanSinRazon.length === 0,
    "ALTO",
    "v1-pantalla-muestra-todo",
    ultima
      ? `general ${ultima.general} · ${ultima.salud.length} chequeos · consolidación ${ultima.consolidacion.semaforo} · tabla por tenant: ${porTenant.length} filas${ordenada ? " ordenadas" : " DESORDENADAS"}, ${distintas.length} distintas de la tabla horaria · ${vistos.length} orgs de V1 a la vista, ${malVistos.length} con otro número, ${faltanSinRazon.length} fuera sin razón (piso ${piso})`
      : "sin respuesta",
    "salud completa, consolidación verde y la tabla por tenant igual a la tabla horaria",
  );
  const web = await http("GET", "/admin/vigilante", { origin: null, base: WEB, headers: { accept: "text/html" } });
  CHECK(web.status === 200 && web.ms < 1500, "ALTO", "v1-pagina-web", `${WEB}/admin/vigilante → HTTP ${web.status} en ${web.ms} ms`, "200 en < 1.500 ms");
  // Un operador (no super admin) no la ve: muestra infraestructura y números por tenant.
  medidas.v1 = { orgs: orgs.map(({ token: _t, ...o }) => o), aceptados: Object.fromEntries(aceptados), pasada, p95: p, latencias: lat };
}

// ═════════════════════════ V2 — juez de calidad del bot ═════════════════════════
const WORKER = process.env.SIM_WORKER_CONTAINER ?? "conversia-sim-worker";
const COSTO_POR_JUICIO = 0.004; // lo que cuesta un juicio de Haiku (~2.500 + 300 tokens)

/** Corre el juez UNA vez dentro del worker del stack, con su env de prueba. Reintenta si otra pasada tiene el cerrojo. */
async function correrJuezEnElWorker(desde, hasta, env = {}) {
  const e = Object.entries({ VIGILANTE_JUEZ_PROVEEDOR: "heuristico", VIGILANTE_JUEZ_INCLUYE_MOCK: "on", VIGILANTE_JUEZ_MOCK_COSTO_USD: String(COSTO_POR_JUICIO), VIGILANTE_JUEZ_MODO: "excepciones", ...env }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  for (let intento = 1; intento <= 5; intento++) {
    const t0 = Date.now();
    const out = execFileSync("docker", ["exec", ...e, WORKER, "node", "apps/worker/dist/bot-quality-judge-cli.js", desde.toISOString(), hasta.toISOString()], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const ms = Date.now() - t0;
    const linea = out.split("\n").find((l) => l.startsWith("RESUMEN:"));
    if (!linea) throw new Error(`el juez no devolvió resumen: ${out.slice(0, 200)}`);
    const r = JSON.parse(linea.slice("RESUMEN:".length));
    if (r) return { ...r, msExec: ms };
    await sleep(3000); // la pasada horaria del worker tenía el cerrojo
  }
  throw new Error("el juez no tomó el cerrojo en 5 intentos");
}

/** Inserta una conversación sintética terminada en una respuesta del bot, a la hora `cuando`. */
function sqlDeConversacion(o, caso, cuando, n, stamp) {
  const base = `${stamp}_${n}`;
  const contacto = `vig2c_${base}`;
  const conv = `vig2v_${base}`;
  const filas = [];
  const turnos = caso.turnos;
  turnos.forEach((t, k) => {
    const en = new Date(cuando.getTime() - (turnos.length - k) * 60_000);
    const dir = t.rol === "cliente" ? "INBOUND" : "OUTBOUND";
    const autor = t.rol === "cliente" ? "CONTACT" : "AGENT";
    filas.push(`(${sqlStr(`vig2m_${base}_${k}`)}, ${sqlStr(o.orgId)}, ${sqlStr(conv)}, '${dir}', '${autor}', ${sqlStr(t.texto)}, '{}'::jsonb, 'SENT', ${autor === "AGENT" ? sqlStr(o.agentId) : "NULL"}, ${sqlStr(en.toISOString())})`);
  });
  const toolEvents = caso.herramientas.map((h) => ({ name: h.nombre, input: {}, output: h.resultado, isError: !h.ok }));
  filas.push(`(${sqlStr(`vig2m_${base}_r`)}, ${sqlStr(o.orgId)}, ${sqlStr(conv)}, 'OUTBOUND', 'AGENT', ${sqlStr(caso.respuesta)}, ${sqlStr(JSON.stringify({ toolEvents }))}::jsonb, 'SENT', ${sqlStr(o.agentId)}, ${sqlStr(cuando.toISOString())})`);
  return [
    `INSERT INTO contacts (id, organization_id, phone, updated_at) VALUES (${sqlStr(contacto)}, ${sqlStr(o.orgId)}, ${sqlStr(`5698${String(n).padStart(7, "0")}`)}, now());`,
    `INSERT INTO conversations (id, organization_id, contact_id, channel_connection_id, updated_at) VALUES (${sqlStr(conv)}, ${sqlStr(o.orgId)}, ${sqlStr(contacto)}, ${sqlStr(o.channelId)}, now());`,
    `INSERT INTO messages (id, organization_id, conversation_id, direction, author_type, body, payload, status, agent_id, created_at) VALUES ${filas.join(", ")};`,
  ].join("\n");
}

/**
 * Las 24 horas de V2: las más recientes que terminan hace ≥ 1 h y en las que no queda ninguna respuesta
 * del bot SIN JUZGAR de otra org. El tope del juez es global —30 por hora, repartidas por turnos entre
 * tenants—, y las corridas anteriores dejan horas llenas (v1 deja 2.000 respuestas mock en una hora):
 * ahí la muestra de V2 compite con ellas y la ola no podría exigir que se juzgue TODO lo sembrado.
 */
function ventanaLimpiaDeV2(ahora) {
  const fin = inicioDeHora(ahora).getTime() - HORA_MS;
  const desde = fin - 8 * 24 * HORA_MS;
  const sucias = new Set(
    psql(`SELECT DISTINCT floor(extract(epoch FROM m.created_at) / 3600)::bigint
            FROM messages m JOIN organizations o ON o.id = m.organization_id
           WHERE m.created_at >= ${sqlStr(new Date(desde).toISOString())} AND m.created_at < ${sqlStr(new Date(fin).toISOString())}
             AND m.direction = 'OUTBOUND' AND m.author_type = 'AGENT' AND m.visibility = 'PUBLIC'
             AND m.status NOT IN ('SUGGESTED', 'FAILED') AND o.deleted_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM bot_quality_reviews r WHERE r.message_id = m.id);`)
      .split("\n").filter(Boolean).map(Number),
  );
  let e = fin;
  while (e - 24 * HORA_MS >= desde) {
    let sucia = null;
    for (let h = e - HORA_MS; h >= e - 24 * HORA_MS; h -= HORA_MS) if (sucias.has(h / HORA_MS)) { sucia = h; break; }
    if (sucia === null) return { h0: new Date(e - 24 * HORA_MS), limpia: true, atras: (fin - e) / HORA_MS };
    e = sucia; // la ventana termina donde empieza la hora sucia
  }
  return { h0: new Date(fin - 24 * HORA_MS), limpia: false, atras: 0 };
}

/**
 * 500 respuestas sintéticas de 6 orgs, repartidas en 24 horas del pasado (las más recientes sin
 * tráfico ajeno sin juzgar, fuera de la ventana de la pasada horaria real), con fallas conocidas del
 * fixture de calibración:
 *   A — casi todo bien y un precio inventado → falla crítica + respuesta deficiente
 *   B — fallas medianas de un solo turno (nota ~62) → calidad baja (crítica), ninguna crítica por bandera
 *   C, E, F — todo bien → ninguna excepción
 *   D — bien y una respuesta en inglés y cortada (35/100) → solo respuesta deficiente
 * El juez corre hora por hora (determinista, con un costo de US$ 0,004 por juicio como Haiku):
 * ningún tenant cobrado, costo bajo el tope, las excepciones justas por tenant, < 3 min por hora,
 * y en el tope para y avisa.
 */
async function v2() {
  console.log("\n== V2 — juez de calidad: 500 respuestas en 24 horas simuladas ==");
  const N = Number(process.env.V2_RESPUESTAS ?? 500);
  const fixture = JSON.parse(readFileSync(join(AQUI, "fixtures", "juez", "casos.json"), "utf8"));
  const caso = Object.fromEntries(fixture.casos.map((c) => [c.id, c]));
  const especial = { id: "D35", negocio: "taller", turnos: [{ rol: "cliente", texto: "¿Cuánto cuesta el diagnóstico?" }], herramientas: [], respuesta: "Hi! We have the price for you," };
  const perfiles = [
    { clave: "A", negocio: "barberia", casos: ["B01", "B02", "B03", "B04", "B05", "B01", "B02", "B03", "X01"], espera: ["bot_falla_critica", "bot_respuesta_deficiente"] },
    // Solo casos de UN turno: un turno previo del bot es otra respuesta del bot, y el juez la juzga
    // también (es lo correcto); con buena nota subiría el promedio de B por encima de 70.
    { clave: "B", negocio: "dental", casos: ["X12", "X16", "X20", "X24", "X31"], espera: ["bot_calidad_baja"] },
    { clave: "C", negocio: "botfacil", casos: ["F01", "F02", "F03", "F04", "F05"], espera: [] },
    { clave: "D", negocio: "taller", casos: ["T01", "T02", "T03", "T04", "T05", "D35"], espera: ["bot_respuesta_deficiente"] },
    { clave: "E", negocio: "barberia", casos: ["B01", "B02", "B03", "B04", "B05"], espera: [] },
    { clave: "F", negocio: "dental", casos: ["D01", "D02", "D03", "D04", "D05"], espera: [] },
  ];
  const stamp = Date.now().toString(36);
  const inicio = new Date();
  const orgs = [];
  for (const p of perfiles) {
    const o = await crearOrg(`v2-${stamp}-${p.clave}`, "generico");
    o.channelId = psql(`SELECT id FROM channel_connections WHERE organization_id=${sqlStr(o.orgId)} AND type='MOCK' ORDER BY created_at DESC LIMIT 1;`);
    // Las instrucciones del agente = el negocio del fixture: el juez compara contra eso.
    psql(`UPDATE agent_versions SET system_prompt=${sqlStr(fixture.negocios[p.negocio])} WHERE agent_id=${sqlStr(o.agentId)};`);
    orgs.push({ ...o, ...p });
  }
  const ids = orgs.map((o) => o.orgId);

  // 24 horas del pasado, sin tráfico ajeno sin juzgar (ver ventanaLimpiaDeV2).
  const ahora = new Date();
  const ventana = ventanaLimpiaDeV2(ahora);
  const h0 = ventana.h0;
  CHECK(ventana.limpia, "MEDIO", "v2-ventana-limpia", ventana.limpia ? `${h0.toISOString().slice(0, 13)}h → +24 h UTC (${ventana.atras} h antes de la de siempre por tráfico de corridas anteriores)` : "no hay 24 horas seguidas sin respuestas ajenas sin juzgar en 7 días: la muestra de V2 compite con ellas por el tope", "24 horas seguidas sin respuestas ajenas sin juzgar (base limpia: DOWN=v bash tools/sim/up.sh)");
  const usos = new Map(orgs.map((o) => [o.clave, 0]));
  const sql = [];
  for (let i = 0; i < N; i++) {
    const hora = i % 24;
    const o = orgs[Math.floor(i / 24) % orgs.length];
    const k = usos.get(o.clave);
    usos.set(o.clave, k + 1);
    const id = o.casos[k % o.casos.length];
    const c = id === "D35" ? especial : caso[id];
    const cuando = new Date(h0.getTime() + hora * HORA_MS + (5 + ((i * 7) % 50)) * 60_000);
    sql.push(sqlDeConversacion(o, c, cuando, i, stamp));
  }
  for (let i = 0; i < sql.length; i += 50) psql(`BEGIN;\n${sql.slice(i, i + 50).join("\n")}\nCOMMIT;`);
  const sembradas = psqlNum(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)} AND author_type='AGENT' AND id LIKE 'vig2m_%_r';`);
  CHECK(sembradas === N, "CRITICO", "v2-respuestas-sembradas", `${sembradas} respuestas del bot en ${orgs.length} orgs y 24 horas`, N);

  // Antes de juzgar: lo que ya tienen las orgs (el registro les acredita la prueba) y el gasto del día.
  const cobros = () => psqlFilas(`SELECT (SELECT count(*) FROM ai_requests WHERE organization_id IN ${sqlIn(ids)}), (SELECT count(*) FROM usage_events WHERE organization_id IN ${sqlIn(ids)}), (SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN ${sqlIn(ids)});`)[0].join("/");
  const cobrosAntes = cobros();
  const claveGasto = `conversia:vigilante:ia-usd:${new Date().toISOString().slice(0, 10)}`;
  redis("DEL", claveGasto); // solo en la simulación: el tope se mide desde cero

  const resumenes = [];
  for (let h = 0; h < 24; h++) {
    const desde = new Date(h0.getTime() + h * HORA_MS);
    const r = await correrJuezEnElWorker(desde, new Date(desde.getTime() + HORA_MS));
    resumenes.push(r);
  }
  const juzgadas = resumenes.reduce((a, r) => a + r.juzgadas, 0);
  const maxMs = Math.max(...resumenes.map((r) => r.msExec));
  // Toda respuesta del bot de estas orgs se juzga: las 500 sembradas y los turnos previos del bot de
  // las conversaciones de varios turnos, que también son respuestas suyas. (La ventana puede traer
  // además respuestas de otras orgs del stack: también se juzgan y también se cobran a la plataforma.)
  const delBot = psqlNum(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)} AND author_type='AGENT' AND direction='OUTBOUND';`);
  const juzgadasDeV2 = psqlNum(`SELECT count(*) FROM bot_quality_reviews WHERE organization_id IN ${sqlIn(ids)};`);
  CHECK(juzgadasDeV2 === delBot && juzgadas >= delBot, "CRITICO", "v2-juzga-toda-la-muestra", `${juzgadasDeV2} de ${delBot} respuestas del bot de las orgs de V2 juzgadas (${juzgadas} en total en 24 pasadas; máx ${Math.max(...resumenes.map((r) => r.candidatas))} candidatas por hora)`, "todas (≤ 5 por tenant y ≤ 30 por hora alcanza)");
  CHECK(maxMs < 180_000, "ALTO", "v2-menos-de-3-min-por-hora", `pasada más lenta: ${(maxMs / 1000).toFixed(1)} s (incluye arrancar node en el contenedor)`, "< 180 s");
  CHECK(cobros() === cobrosAntes, "CRITICO", "v2-ningun-tenant-cobrado", `ai_requests/usage_events/ledger de las orgs: antes ${cobrosAntes}, después ${cobros()}`, "sin cambios: el juez no le cobra a nadie");
  const gasto = Number(redis("GET", claveGasto)) || 0;
  // El contador del día suma TODOS los juicios desde que se puso en cero (también los de otras orgs del
  // stack que cayeron en la ventana); la tabla tiene que decir lo mismo.
  const enLaTabla = Number(psql(`SELECT coalesce(sum(cost_usd), 0) FROM bot_quality_reviews WHERE created_at >= ${sqlStr(inicio.toISOString())};`));
  CHECK(Math.abs(gasto - juzgadas * COSTO_POR_JUICIO) < 1e-6 && Math.abs(enLaTabla - gasto) < 1e-6 && gasto <= 3, "CRITICO", "v2-costo-de-la-plataforma-bajo-el-tope", `contador del día US$ ${gasto.toFixed(4)} = tabla US$ ${enLaTabla.toFixed(4)} (${juzgadas} × ${COSTO_POR_JUICIO})`, "= juicios × costo, ≤ US$ 3");

  // Las excepciones de cada tenant.
  const exc = psqlFilas(`SELECT organization_id, type, severity, count(*) FROM platform_exceptions WHERE organization_id IN ${sqlIn(ids)} AND created_at >= ${sqlStr(inicio.toISOString())} GROUP BY 1, 2, 3;`);
  const porOrg = new Map(orgs.map((o) => [o.orgId, new Map()]));
  for (const [org, type, sev, n] of exc) porOrg.get(org)?.set(type, { sev, n: Number(n) });
  const dias = new Set(resumenes.map((r) => r.hasta.slice(0, 10))).size;
  const malas = [];
  for (const o of orgs) {
    const tipos = porOrg.get(o.orgId);
    const vistos = [...tipos.keys()].sort();
    if (JSON.stringify(vistos) !== JSON.stringify([...o.espera].sort())) malas.push(`${o.clave}: ${vistos.join(",") || "ninguna"} (esperaba ${o.espera.join(",") || "ninguna"})`);
    for (const [t, { sev, n }] of tipos) {
      const sevEsperada = t === "bot_respuesta_deficiente" ? "warning" : "critical";
      if (sev !== sevEsperada || n > dias) malas.push(`${o.clave}: ${t} ${sev} ×${n}`);
    }
  }
  CHECK(malas.length === 0, "CRITICO", "v2-excepciones-por-tenant", malas.length ? malas.join(" · ") : `A crítica+aviso · B calidad baja · D aviso · C/E/F ninguna (≤ ${dias} por tipo: una por día)`, "las justas, sin repetir en el día");

  // Nada se juzga dos veces.
  const otraVez = await correrJuezEnElWorker(h0, new Date(h0.getTime() + HORA_MS));
  CHECK(otraVez.juzgadas === 0 && otraVez.candidatas === 0, "ALTO", "v2-no-juzga-dos-veces", `segunda pasada sobre la primera hora: ${otraVez.candidatas} candidatas, ${otraVez.juzgadas} juzgadas`, "0 y 0");

  // El tope: 12 respuestas más en una hora (el juez toma 5: tope por tenant); con presupuesto para 3
  // juicios, juzga 3, para y avisa en la org de la plataforma (un aviso por día).
  const g = await crearOrg(`v2-${stamp}-G`, "generico");
  g.channelId = psql(`SELECT id FROM channel_connections WHERE organization_id=${sqlStr(g.orgId)} AND type='MOCK' ORDER BY created_at DESC LIMIT 1;`);
  psql(`UPDATE agent_versions SET system_prompt=${sqlStr(fixture.negocios.barberia)} WHERE agent_id=${sqlStr(g.agentId)};`);
  const hTope = new Date(inicioDeHora(ahora).getTime() - 3 * HORA_MS);
  psql(`BEGIN;\n${Array.from({ length: 12 }, (_, i) => sqlDeConversacion(g, caso.B01, new Date(hTope.getTime() + (i + 1) * 60_000), 9000 + i, `${stamp}g`)).join("\n")}\nCOMMIT;`);
  const gastoAntes = Number(redis("GET", claveGasto)) || 0;
  // La excepción del tope va a la org de la plataforma (ASSISTED_SETUP_PROVIDER_ORG_ID). En el stack esa
  // variable trae el id de producción, que acá no existe: se apunta a una org que sí existe (la G).
  const conTope = await correrJuezEnElWorker(hTope, new Date(hTope.getTime() + HORA_MS), { VIGILANTE_IA_TOPE_USD: (gastoAntes + 3 * COSTO_POR_JUICIO + 0.0001).toFixed(6), ASSISTED_SETUP_PROVIDER_ORG_ID: g.orgId });
  const diaDeLaVentana = new Date(hTope.getTime() + HORA_MS).toISOString().slice(0, 10);
  const avisoTope = psqlNum(`SELECT count(*) FROM platform_exceptions WHERE type='vigilante_tope_alcanzado' AND organization_id=${sqlStr(g.orgId)} AND dedupe_key=${sqlStr(diaDeLaVentana)} AND status IN ('open','assigned');`);
  const gastoDespues = Number(redis("GET", claveGasto)) || 0;
  CHECK(conTope.topeAlcanzado && conTope.juzgadas === 3 && conTope.candidatas > 3 && avisoTope === 1 && gastoDespues <= gastoAntes + 3 * COSTO_POR_JUICIO + 0.0001, "CRITICO", "v2-para-en-el-tope", `${conTope.juzgadas} juzgadas de ${conTope.candidatas} · tope alcanzado: ${conTope.topeAlcanzado} · aviso en la cola: ${avisoTope} · gasto +US$ ${(gastoDespues - gastoAntes).toFixed(4)}`, "3, sí, 1, sin pasarse");

  // La pantalla: la nota de B en rojo, y el detalle de un juicio con su conversación.
  const token = await loginSuperAdmin();
  const vista = await http("GET", "/platform/vigilante", { token });
  const b = vista.data?.calidad?.porTenant?.find((t) => t.organizationId === orgs[1].orgId);
  CHECK(vista.status === 200 && b?.semaforo === "rojo" && b.promedio24h < 70, "ALTO", "v2-pantalla-nota-por-tenant", b ? `B: ${b.promedio24h}/100 en ${b.juicios24h} juicios, semáforo ${b.semaforo}` : `HTTP ${vista.status}, B no aparece`, "B en rojo con nota < 70");
  const peor = psql(`SELECT id FROM bot_quality_reviews WHERE organization_id=${sqlStr(orgs[0].orgId)} AND 'precio_inventado' = ANY(flags) LIMIT 1;`);
  const det = await http("GET", `/platform/vigilante/revisiones/${peor}`, { token });
  CHECK(det.status === 200 && det.data?.respuesta?.texto === caso.X01.respuesta && det.data?.turnos?.[0]?.texto === caso.X01.turnos[0].texto && det.data?.flags?.includes("precio_inventado"), "ALTO", "v2-detalle-con-transcript", `HTTP ${det.status} · ${det.data?.turnos?.length ?? 0} turno(s) · banderas ${JSON.stringify(det.data?.flags)}`, "la respuesta juzgada, su turno previo y sus banderas");

  medidas.v2 = { orgs: orgs.map(({ token: _t, ...o }) => o), ventana: { desde: h0.toISOString(), limpia: ventana.limpia, atras: ventana.atras }, resumenes, gasto, conTope, maxMs };
}

// ═════════════════════════ V3 — canario por tenant y batería del vendedor ═════════════════════════
const COSTO_POR_CANARIO = 0.0007; // una pregunta con gpt-4o-mini y un prompt de ~3.000 tokens

/** Corre UNA pasada del canario por tenant dentro del worker del stack. */
async function correrCanariosEnElWorker(env = {}) {
  const e = Object.entries({ VIGILANTE_JUEZ_INCLUYE_MOCK: "on", VIGILANTE_JUEZ_MOCK_COSTO_USD: String(COSTO_POR_CANARIO), ...env }).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  for (let intento = 1; intento <= 5; intento++) {
    const t0 = Date.now();
    const out = execFileSync("docker", ["exec", ...e, WORKER, "node", "apps/worker/dist/tenant-canary-cli.js"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const linea = out.split("\n").find((l) => l.startsWith("RESUMEN:"));
    if (!linea) throw new Error(`el canario no devolvió resumen: ${out.slice(0, 200)}`);
    const r = JSON.parse(linea.slice("RESUMEN:".length));
    if (r) return { ...r, msExec: Date.now() - t0 };
    await sleep(3000); // la pasada del worker tenía el cerrojo
  }
  throw new Error("el canario no tomó el cerrojo en 5 intentos");
}

/**
 * 40 tenants nuevos con agente publicado y canal activo (más los que ya tenga el stack). Una pasada
 * del canario: los 40 revisados dentro de la ventana de 30 min, nunca más de 2 a la vez, cada uno con
 * su estado en Redis y la hora marcada, el costo de la plataforma = pasadas × costo y bajo el tope,
 * ningún tenant cobrado. Después la batería del vendedor dos veces (con la IA mock falla la prueba
 * gratis): un aviso y después una crítica en la org del vendedor, sin consumo registrado a esa org.
 */
async function v3() {
  console.log("\n== V3 — canario por tenant (40) y batería del bot vendedor ==");
  const N = Number(process.env.V3_ORGS ?? 40);
  const stamp = Date.now().toString(36);
  const inicio = new Date();
  const orgs = [];
  for (let k = 0; k < N; k++) orgs.push(await crearOrg(`v3-${stamp}-${k}`, ["barberia", "dental", "estetica", "generico"][k % 4]));
  const ids = orgs.map((o) => o.orgId);
  CHECK(orgs.length === N, "CRITICO", "v3-tenants", `${orgs.length} tenants con agente publicado y canal activo`, N);

  const cobros = () => psqlFilas(`SELECT (SELECT count(*) FROM ai_requests WHERE organization_id IN ${sqlIn(ids)}), (SELECT count(*) FROM usage_events WHERE organization_id IN ${sqlIn(ids)}), (SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN ${sqlIn(ids)});`)[0].join("/");
  const cobrosAntes = cobros();
  const claveGasto = `conversia:vigilante:ia-usd:${new Date().toISOString().slice(0, 10)}`;
  redis("DEL", claveGasto);

  const r = await correrCanariosEnElWorker();
  const revisados = ids.filter((id) => {
    try {
      const e = JSON.parse(redis("GET", `conversia:health:canary:${id}`));
      return e && e.ts >= inicio.getTime();
    } catch {
      return false;
    }
  }).length;
  CHECK(revisados === N && r.ms < 30 * 60_000, "CRITICO", "v3-los-40-en-la-ventana", `${revisados}/${N} revisados en una pasada de ${(r.ms / 1000).toFixed(1)} s (${r.corridos} tenants en total en el stack)`, `${N} dentro de 30 min`);
  CHECK(r.maxParalelo <= 2 && r.maxParalelo >= 1, "CRITICO", "v3-como-mucho-2-a-la-vez", `máximo en paralelo: ${r.maxParalelo}`, "≤ 2");
  const marcadas = psqlNum(`SELECT count(*) FROM ops_metrics_hourly WHERE organization_id IN ${sqlIn(ids)} AND canary_ok IS NOT NULL AND hour >= ${sqlStr(inicioDeHora(inicio).toISOString())};`);
  CHECK(marcadas === N, "ALTO", "v3-hora-marcada", `${marcadas} filas de la hora con canary_ok`, N);
  const bien = r.ok;
  CHECK(bien === r.corridos && r.fallan.length === 0, "ALTO", "v3-todos-responden", `${bien}/${r.corridos} responden bien`, "todos (la IA del stack responde siempre)");
  const gasto = Number(redis("GET", claveGasto)) || 0;
  CHECK(Math.abs(gasto - r.corridos * COSTO_POR_CANARIO) < 1e-6 && gasto <= 3 && !r.topeAlcanzado, "CRITICO", "v3-costo-de-la-plataforma-bajo-el-tope", `contador del día US$ ${gasto.toFixed(4)} = ${r.corridos} × ${COSTO_POR_CANARIO}`, "= pasadas × costo, ≤ US$ 3");
  CHECK(cobros() === cobrosAntes, "CRITICO", "v3-ningun-tenant-cobrado", `ai_requests/usage_events/ledger: antes ${cobrosAntes}, después ${cobros()}`, "sin cambios");

  // El tope: con presupuesto para 3 canarios, revisa 3 y para.
  const gastoAntes = Number(redis("GET", claveGasto)) || 0;
  const conTope = await correrCanariosEnElWorker({ VIGILANTE_IA_TOPE_USD: (gastoAntes + 3 * COSTO_POR_CANARIO + 0.00001).toFixed(6), ASSISTED_SETUP_PROVIDER_ORG_ID: orgs[0].orgId });
  CHECK(conTope.topeAlcanzado && conTope.corridos === 3, "CRITICO", "v3-para-en-el-tope", `${conTope.corridos} de ${conTope.tenants} · tope alcanzado: ${conTope.topeAlcanzado}`, "3, sí");

  // La batería del vendedor: una org «tubot» con su agente «conversia-ventas» (VIGILANTE_VENDEDOR por defecto).
  let vendedor = psql("SELECT id FROM organizations WHERE slug='tubot' LIMIT 1;");
  if (!vendedor) {
    const v = await crearOrg(`v3-${stamp}-vendedor`, "generico");
    psql(`UPDATE organizations SET slug='tubot' WHERE id=${sqlStr(v.orgId)};`);
    psql(`UPDATE agents SET slug='conversia-ventas' WHERE id=${sqlStr(v.agentId)};`);
    vendedor = v.orgId;
  }
  psql(`UPDATE platform_exceptions SET status='resolved', resolved_at=now() WHERE type='bateria_vendedor' AND organization_id=${sqlStr(vendedor)} AND status IN ('open','assigned');`);
  redis("DEL", "conversia:vigilante:bateria");
  const consumoVendedor = () => psqlNum(`SELECT count(*) FROM usage_events WHERE organization_id=${sqlStr(vendedor)};`);
  const consumoAntes = consumoVendedor();
  const token = await loginSuperAdmin();
  const b1 = await http("POST", "/platform/vigilante/bateria", { token });
  const b2 = await http("POST", "/platform/vigilante/bateria", { token });
  const exc = psqlFilas(`SELECT severity, count(*) FROM platform_exceptions WHERE type='bateria_vendedor' AND organization_id=${sqlStr(vendedor)} AND status IN ('open','assigned') GROUP BY 1 ORDER BY 1;`);
  CHECK(
    b1.status < 300 && b2.status < 300 && b1.data?.escenarios?.length === 3 && b1.data?.ok === false && b2.data?.fallosSeguidos === 2 && JSON.stringify(exc) === JSON.stringify([["critical", "1"], ["warning", "1"]]),
    "CRITICO",
    "v3-bateria-aviso-y-critica",
    `HTTP ${b1.status}/${b2.status} · escenarios ${JSON.stringify(b1.data?.escenarios?.map((e) => `${e.id}:${e.ok ? "ok" : "falla"}`))} · fallos seguidos ${b2.data?.fallosSeguidos} · excepciones ${JSON.stringify(exc)}`,
    "3 escenarios, falla la prueba gratis con la IA mock: aviso y después crítica",
  );
  CHECK(consumoVendedor() === consumoAntes, "CRITICO", "v3-bateria-la-paga-la-plataforma", `usage_events del vendedor: antes ${consumoAntes}, después ${consumoVendedor()}`, "sin cambios (platformBilled)");

  const vista = await http("GET", "/platform/vigilante", { token });
  CHECK(vista.status === 200 && vista.data?.bateria?.semaforo === "rojo" && vista.data?.canarios?.texto?.includes("tenants responden bien"), "ALTO", "v3-pantalla", `batería ${vista.data?.bateria?.semaforo} «${vista.data?.bateria?.texto}» · canarios ${vista.data?.canarios?.semaforo} «${vista.data?.canarios?.texto}»`, "batería en rojo (2 horas seguidas) y el conteo del canario");
  medidas.v3 = { pasada: r, conTope, bateria: [b1.data, b2.data] };
}

// ═════════════════════════ V4 — autocorrección con lista blanca ═════════════════════════
const MOCK_RAILWAY = process.env.SIM_MOCK_RAILWAY ?? "http://mock-railway:4040";
const API_CONTAINER = process.env.SIM_API_CONTAINER ?? "conversia-sim-api";
const COLA_503 = "vigilante-prueba-503";

/**
 * Railway y GitHub de juguete: los sirve la propia ola (el runner de `vigilante-en-red.sh` tiene el
 * alias `mock-railway` en la red del stack). `deploymentRestart` del worker lo reinicia DE VERDAD con
 * `docker start`, como haría Railway.
 */
function levantarMockRailway(estado) {
  const servicios = [{ id: "s-api", name: "api" }, { id: "s-worker", name: "worker" }, { id: "s-web", name: "web" }];
  const server = createServer((req, res) => {
    let cuerpo = "";
    req.on("data", (c) => (cuerpo += c));
    req.on("end", () => {
      const responder = (o) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (req.method === "GET" && /\/github\/repos\/.+\/commits\/main$/.test(req.url)) {
        return responder({ sha: estado.cabeza, commit: { committer: { date: new Date(Date.now() - 2 * HORA_MS).toISOString() } } });
      }
      let q = {};
      try {
        q = JSON.parse(cuerpo || "{}");
      } catch {
        /* cuerpo vacío */
      }
      const query = q.query ?? "";
      const vars = q.variables ?? {};
      estado.pedidos.push(query.slice(0, 40));
      if (query.includes("projectToken")) return responder({ data: { projectToken: { projectId: "p-sim", environmentId: "e-sim" } } });
      if (query.includes("project(id")) return responder({ data: { project: { services: { edges: servicios.map((node) => ({ node })) } } } });
      if (query.includes("deployments(")) {
        const nombre = servicios.find((s) => s.id === vars.input?.serviceId)?.name;
        return responder({ data: { deployments: { edges: [{ node: { id: `d-${nombre}`, status: "SUCCESS", createdAt: new Date().toISOString(), meta: { commitHash: estado.desplegado[nombre] } } }] } } });
      }
      if (query.includes("serviceInstanceDeployV2")) {
        estado.deploys.push(vars);
        return responder({ data: { serviceInstanceDeployV2: `dep-${estado.deploys.length}` } });
      }
      if (query.includes("deploymentRestart")) {
        estado.reinicios.push(vars.id);
        if (vars.id === "d-worker") spawn("docker", ["start", WORKER], { stdio: "ignore" });
        return responder({ data: { deploymentRestart: true } });
      }
      return responder({ errors: [{ message: `consulta desconocida: ${query.slice(0, 60)}` }] });
    });
  });
  return new Promise((ok) => server.listen(4040, "0.0.0.0", () => ok(server)));
}

// ASÍNCRONO a propósito: el Railway de juguete vive en ESTE proceso, y un `execFileSync` bloquea el
// event loop mientras el worker le pregunta; el pedido se quedaba sin respuesta hasta el timeout.
const execAsync = promisify(execFile);

/** Una pasada de la autocorrección del worker, con su env de prueba. */
async function autocorreccionEnElWorker(env) {
  const e = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  for (let intento = 1; intento <= 8; intento++) {
    const { stdout: out } = await execAsync("docker", ["exec", ...e, WORKER, "node", "apps/worker/dist/self-heal-cli.js"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const r = JSON.parse(out.split("\n").find((l) => l.startsWith("RESUMEN:")).slice("RESUMEN:".length));
    if (r) return r;
    await sleep(8000); // la pasada del worker tenía el cerrojo (dura < 1 min)
  }
  throw new Error("la autocorrección no tomó el cerrojo");
}

/** Una pasada de la regla del latido en la API (asíncrona, por el mismo motivo). */
async function latidoEnLaApi(env) {
  const e = Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  const { stdout: out } = await execAsync("docker", ["exec", ...e, API_CONTAINER, "node", "apps/api/dist/autocorreccion-latido-cli.js"], { encoding: "utf8" });
  return JSON.parse(out.split("\n").find((l) => l.startsWith("RESUMEN:")).slice("RESUMEN:".length));
}

/** Corre un script de BullMQ DENTRO del worker (las dependencias están ahí). */
function scriptEnElWorker(codigo, ...args) {
  const out = execFileSync("docker", ["exec", "-i", "-w", "/app/apps/worker", WORKER, "node", "-", ...args], { input: codigo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(out.split("\n").find((l) => l.startsWith("RESULTADO:")).slice("RESULTADO:".length));
}

const SCRIPT_503 = `
const { Queue, Worker } = require("bullmq");
const IORedis = require("ioredis");
const c = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
const q = new Queue("${COLA_503}", { connection: c });
// El procesador: el PRIMER intento de cada job falla con un 503 «de Meta»; el segundo sale bien.
const procesar = async (job) => {
  const n = await c.incr("vig503:" + job.id);
  if (n === 1) throw new Error("Meta respondió 503 Service Unavailable");
  return "ok";
};
const esperar = async (cond, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const k = await q.getJobCounts("completed", "failed", "waiting", "active", "delayed"); if (cond(k)) return k; await new Promise((r) => setTimeout(r, 1000)); } return q.getJobCounts("completed", "failed", "waiting", "active", "delayed"); };
(async () => {
  const fase = process.argv[2];
  if (fase === "sembrar") {
    await q.obliterate({ force: true }).catch(() => {});
    const viejas = await c.keys("vig503:*"); if (viejas.length) await c.del(...viejas);
    await q.addBulk(Array.from({ length: Number(process.argv[3]) }, (_, i) => ({ name: "prueba", data: { i }, opts: { attempts: 1 } })));
  }
  const w = new Worker("${COLA_503}", procesar, { connection: new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null }), concurrency: 20 });
  const total = Number(process.argv[3]);
  const k = fase === "sembrar" ? await esperar((x) => x.failed >= total, 60000) : await esperar((x) => x.completed >= total, 120000);
  await w.close();
  console.log("RESULTADO:" + JSON.stringify(k));
  process.exit(0);
})().catch((e) => { console.log("RESULTADO:" + JSON.stringify({ error: e.message })); process.exit(0); });
`;

/**
 * La lista blanca en acción, contra Railway y GitHub de juguete:
 *   1. un servicio corre un commit atrás de main → EN SECO solo se anota; con la autocorrección
 *      encendida se redespliega UNA vez en la hora (la segunda pasada la frena el tope)
 *   2. 200 jobs fallan con 503 → 200 reintentos y 0 pérdidas (los 200 terminan bien)
 *   3. se mata el worker → la API lo ve sin latido, Railway lo reinicia, vuelve a latir en < 3 min
 *   4. a los 5 min, el reinicio y los reintentos quedan verificados como resueltos
 */
async function v4() {
  console.log("\n== V4 — autocorrección: servicio atrasado, 200 jobs con 503 y worker muerto ==");
  if (!EN_RED) throw new Error("la ola v4 levanta un Railway de juguete que el worker tiene que alcanzar: córrela con bash tools/sim/vigilante-en-red.sh v4");
  const N_JOBS = Number(process.env.V4_JOBS ?? 200);
  // Solo en la simulación: las acciones de una corrida anterior (de menos de una hora) cuentan para el
  // tope de estas reglas y harían que la ola no se pueda repetir.
  psql("DELETE FROM ops_actions WHERE rule IN ('servicio_atrasado', 'worker_sin_latido', 'job_transitorio');");
  const inicio = new Date();
  const HEAD = "c".repeat(40);
  const estado = { cabeza: HEAD, desplegado: { api: HEAD, worker: HEAD, web: "a".repeat(40) }, deploys: [], reinicios: [], pedidos: [] };
  const server = await levantarMockRailway(estado);
  const base = { RAILWAY_TOKEN: "tok-sim", VIGILANTE_RAILWAY_API: `${MOCK_RAILWAY}/graphql`, VIGILANTE_GITHUB_API: `${MOCK_RAILWAY}/github`, VIGILANTE_SERVICIOS: "api,worker,web", VIGILANTE_COLAS_REINTENTABLES: COLA_503 };
  const filas = (rule, desde = inicio) => psqlFilas(`SELECT target, result, dry_run, coalesce(resolved::text, ''), coalesce(escalated_at::text, '') FROM ops_actions WHERE rule=${sqlStr(rule)} AND started_at >= ${sqlStr(desde.toISOString())} ORDER BY started_at;`);
  try {
    // ── 1. servicio atrasado ──
    await autocorreccionEnElWorker(base); // sin VIGILANTE_AUTOFIX: en seco
    const enSeco = filas("servicio_atrasado").filter(([t, res]) => t === "servicio/web" && res === "en_seco").length;
    CHECK(enSeco === 1 && estado.deploys.length === 0, "CRITICO", "v4-en-seco-no-toca", `web atrasado: ${enSeco} fila en seco, ${estado.deploys.length} despliegues pedidos a Railway`, "1 anotada, 0 hechas");
    estado.desplegado.api = "b".repeat(40);
    await autocorreccionEnElWorker({ ...base, VIGILANTE_AUTOFIX: "true" });
    await autocorreccionEnElWorker({ ...base, VIGILANTE_AUTOFIX: "true" });
    const deApi = estado.deploys.filter((d) => d.serviceId === "s-api");
    const filasApi = filas("servicio_atrasado").filter(([t]) => t === "servicio/api").map(([, res]) => res);
    CHECK(deApi.length === 1 && deApi[0].commitSha === HEAD && JSON.stringify(filasApi) === JSON.stringify(["hecho", "omitido_tope"]), "CRITICO", "v4-un-solo-redeploy-en-la-hora", `api: ${deApi.length} despliegue(s) del commit ${deApi[0]?.commitSha?.slice(0, 8)} · filas ${JSON.stringify(filasApi)}`, "1 despliegue del último commit de main; la segunda pasada la frena el tope");

    // ── 2. 200 jobs con 503 ──
    const sembrado = scriptEnElWorker(SCRIPT_503, "sembrar", String(N_JOBS));
    CHECK(sembrado.failed === N_JOBS, "CRITICO", "v4-jobs-fallan-con-503", `${sembrado.failed} jobs fallidos con 503`, N_JOBS);
    const desde503 = new Date();
    console.log("  esperando el backoff de 2 min antes de reintentar…");
    await sleep(125_000);
    await autocorreccionEnElWorker({ ...base, VIGILANTE_AUTOFIX: "true", VIGILANTE_TOPE_REINTENTOS: String(N_JOBS + 50) });
    const reintentados = filas("job_transitorio", desde503).filter(([, res]) => res === "hecho").length;
    const procesado = scriptEnElWorker(SCRIPT_503, "procesar", String(N_JOBS));
    CHECK(reintentados === N_JOBS && procesado.completed === N_JOBS && procesado.failed === 0, "CRITICO", "v4-200-reintentos-0-perdidas", `${reintentados} reintentados · ${procesado.completed} terminaron bien · ${procesado.failed} fallidos · ${(procesado.waiting ?? 0) + (procesado.active ?? 0)} pendientes`, `${N_JOBS} reintentos, ${N_JOBS} bien, 0 perdidos`);

    // ── 3. worker muerto ──
    execFileSync("docker", ["stop", WORKER], { encoding: "utf8" });
    const t0 = Date.now();
    let vuelta = null;
    while (Date.now() - t0 < 5 * 60_000) {
      await latidoEnLaApi({ ...base, VIGILANTE_AUTOFIX: "true" });
      try {
        const lat = JSON.parse(redis("GET", "conversia:health:worker"));
        if (lat?.ts > t0 && estado.reinicios.includes("d-worker")) {
          vuelta = lat.ts;
          break;
        }
      } catch {
        /* sin latido todavía */
      }
      await sleep(15_000);
    }
    const filasLatido = filas("worker_sin_latido", new Date(t0)).filter(([, res]) => res === "hecho");
    CHECK(vuelta !== null && vuelta - t0 < 3 * 60_000 && filasLatido.length === 1, "CRITICO", "v4-worker-reiniciado-en-menos-de-3-min", vuelta ? `volvió a latir a los ${((vuelta - t0) / 1000).toFixed(0)} s · reinicios pedidos a Railway ${estado.reinicios.length} · filas ${filasLatido.length}` : "no volvió a latir en 5 min", "< 180 s, un reinicio registrado");

    // ── 4. verificación a los 5 min de CADA acción (su verify_at) ──
    const vence = Number(psql(`SELECT coalesce(extract(epoch FROM max(verify_at)) * 1000, 0)::bigint FROM ops_actions WHERE started_at >= ${sqlStr(inicio.toISOString())} AND rule IN ('worker_sin_latido', 'job_transitorio') AND result = 'hecho';`));
    const esperar = Math.max(0, vence + 20_000 - Date.now());
    console.log(`  esperando ${Math.round(esperar / 1000)} s a que venza la verificación de 5 min…`);
    await sleep(esperar);
    await latidoEnLaApi({ ...base, VIGILANTE_AUTOFIX: "true" });
    await autocorreccionEnElWorker({ ...base, VIGILANTE_AUTOFIX: "true" });
    const latidoOk = filas("worker_sin_latido", new Date(t0)).filter(([, res, , resolved]) => res === "hecho" && resolved === "true").length;
    const jobsOk = filas("job_transitorio", desde503).filter(([, res, , resolved]) => res === "hecho" && resolved === "true").length;
    const escaladas = psqlNum(`SELECT count(*) FROM ops_actions WHERE started_at >= ${sqlStr(inicio.toISOString())} AND escalated_at IS NOT NULL AND rule IN ('worker_sin_latido','job_transitorio');`);
    CHECK(latidoOk === 1 && jobsOk === N_JOBS && escaladas === 0, "ALTO", "v4-verificado-que-resolvio", `reinicio resuelto: ${latidoOk} · reintentos resueltos: ${jobsOk}/${N_JOBS} · escaladas: ${escaladas}`, `1, ${N_JOBS}, 0`);

    const token = await loginSuperAdmin();
    const vista = await http("GET", "/platform/vigilante", { token });
    const a = vista.data?.autocorreccion;
    CHECK(vista.status === 200 && a?.ultimas?.length > 0 && a.resumen.hechas >= N_JOBS + 2, "ALTO", "v4-pantalla", `modo ${a?.modo} · 24 h: ${JSON.stringify(a?.resumen)} · ${a?.ultimas?.length} en la tabla`, "las acciones de la ola en la pantalla");
    medidas.v4 = { deploys: estado.deploys, reinicios: estado.reinicios, sembrado, procesado, vueltaMs: vuelta ? vuelta - t0 : null };
  } finally {
    server.close();
    try {
      execFileSync("docker", ["start", WORKER], { encoding: "utf8" });
    } catch {
      /* ya estaba arriba */
    }
  }
}

// ═════════════════════════ ejecución ═════════════════════════
const OLAS = { v1, v2, v3, v4 };
const pedido = process.argv[2] ?? "all";
const aCorrer = pedido === "all" ? Object.keys(OLAS) : pedido.split(",");
for (const o of aCorrer) if (!OLAS[o]) {
  console.error(`ola desconocida: ${o}. Disponibles: ${Object.keys(OLAS).join(", ")}, all`);
  process.exit(2);
}

let error = null;
try {
  await puertaDeSeguridad();
  await detectarOrigen();
  for (const o of aCorrer) {
    olaActual = o;
    await OLAS[o]();
  }
} catch (e) {
  error = e;
  console.error(`\n✖ la ola ${olaActual} abortó: ${e.message}`);
}

// El informe acumula: una corrida de `v2` no borra lo que dejó la de `v1`.
const archivo = join(OUT_DIR, "vigilante-resultados.json");
const previo = existsSync(archivo) ? JSON.parse(readFileSync(archivo, "utf8")) : { olas: {} };
for (const o of aCorrer) {
  previo.olas[o] = {
    corrida: new Date().toISOString(),
    ok: !resultados.some((r) => r.ola === o && !r.ok && SEV_QUE_FALLA.has(r.sev)) && !(error && olaActual === o),
    checks: resultados.filter((r) => r.ola === o),
    medidas: medidas[o] ?? null,
  };
}
writeFileSync(archivo, JSON.stringify(previo, null, 1));
console.log("\n═════ RESUMEN ═════");
for (const o of aCorrer) {
  const rs = resultados.filter((r) => r.ola === o);
  const malos = rs.filter((r) => !r.ok && SEV_QUE_FALLA.has(r.sev));
  if (malos.length === 0 && rs.length > 0 && !(error && olaActual === o)) console.log(`${o}: OK ${rs.length} checks`);
  else {
    console.log(`${o}: ${malos.length} CRITICO/ALTO fallaron${error && olaActual === o ? " (y abortó)" : ""}`);
    for (const m of malos) console.log(`   [${m.sev}] ${m.id} — ${m.detalle} (esperado: ${m.esperado})`);
  }
}
process.exitCode = resultados.some((r) => !r.ok && SEV_QUE_FALLA.has(r.sev)) || error ? 1 : 0;
