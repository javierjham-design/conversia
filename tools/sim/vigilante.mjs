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
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  const quietas = psqlNum(`SELECT count(*) FROM ops_metrics_hourly WHERE organization_id IS NOT NULL AND inbound + bot_replied + human_replied + send_failed = 0 AND ai_cost_usd = 0;`);
  CHECK(quietas === 0, "MEDIO", "v1-sin-filas-de-ceros", `${quietas} filas de orgs sin tráfico`, "0 (una org sin tráfico no tiene fila)");

  // La pantalla: la API, 20 lecturas seguidas y 20 de a 5, y la página.
  const token = await loginSuperAdmin();
  const lat = [];
  let ultima = null;
  for (let k = 0; k < 20; k++) {
    const r = await http("GET", "/platform/vigilante", { token });
    if (r.status === 200) ultima = r.data;
    lat.push(r.status === 200 ? r.ms : 99_999);
  }
  for (let k = 0; k < 4; k++) {
    const rs = await Promise.all(Array.from({ length: 5 }, () => http("GET", "/platform/vigilante", { token })));
    for (const r of rs) lat.push(r.status === 200 ? r.ms : 99_999);
  }
  const p = p95(lat);
  CHECK(p !== null && p < 1500, "ALTO", "v1-pantalla-responde-rapido", `GET /platform/vigilante p95 ${p} ms (máx ${Math.max(...lat)} ms, ${lat.length} lecturas)`, "< 1.500 ms");
  const vistos = (ultima?.metricas?.porTenant ?? []).filter((t) => aceptados.has(t.organizationId));
  const malVistos = vistos.filter((t) => t.inbound !== aceptados.get(t.organizationId));
  CHECK(
    ultima && ultima.salud?.length >= 8 && ultima.consolidacion?.semaforo === "verde" && vistos.length > 0 && malVistos.length === 0,
    "ALTO",
    "v1-pantalla-muestra-todo",
    ultima ? `general ${ultima.general} · ${ultima.salud.length} chequeos · consolidación ${ultima.consolidacion.semaforo} · ${vistos.length} orgs de V1 en la tabla por tenant, ${malVistos.length} con otro número` : "sin respuesta",
    "salud completa, consolidación verde y los entrantes por tenant iguales a los aceptados",
  );
  const web = await http("GET", "/admin/vigilante", { origin: null, base: WEB, headers: { accept: "text/html" } });
  CHECK(web.status === 200 && web.ms < 1500, "ALTO", "v1-pagina-web", `${WEB}/admin/vigilante → HTTP ${web.status} en ${web.ms} ms`, "200 en < 1.500 ms");
  // Un operador (no super admin) no la ve: muestra infraestructura y números por tenant.
  medidas.v1 = { orgs: orgs.map(({ token: _t, ...o }) => o), aceptados: Object.fromEntries(aceptados), pasada, p95: p, latencias: lat };
}

// ═════════════════════════ ejecución ═════════════════════════
const OLAS = { v1 };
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
