#!/usr/bin/env node
/**
 * PRUEBAS DE CARGA DE PRELANZAMIENTO (dic-2026) — una «ola» por etapa de
 * `docs/PROMPT_PRELANZAMIENTO_2026-12.md`. Mismo estilo que `sim250.mjs`:
 * `CHECK(cond, severidad, id, detalle, esperado)`.
 *
 *   bash tools/sim/up.sh                       # stack de simulación (mock IA/WhatsApp, Postgres 5433)
 *   node tools/sim/prelanzamiento.mjs e1       # una ola
 *   node tools/sim/prelanzamiento.mjs all      # todas
 *
 * SOLO contra el stack de simulación: aborta si la API no es local o si la base no es
 * `conversia_sim`. Nunca producción.
 *
 * Lee la base con `psql` DENTRO del contenedor de Postgres del stack (no hace falta psql en el
 * host) y Redis con `redis-cli` dentro del suyo. Si el host tiene los dos, `SIM_PSQL=psql`
 * los usa directo (como `sim250`).
 *
 * Cada ola termina con `OK <n> checks` o con la lista de CRITICO/ALTO que fallaron, y el
 * proceso sale con 1 si alguno falló.
 */
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AQUI = dirname(fileURLToPath(import.meta.url));
const API = process.env.SIM_API ?? "http://127.0.0.1:4000";
const PG_CONTAINER = process.env.SIM_PG_CONTAINER ?? "conversia-sim-postgres";
const REDIS_CONTAINER = process.env.SIM_REDIS_CONTAINER ?? "conversia-sim-redis";
const PG_DB = process.env.SIM_PG_DB ?? "conversia_sim";
const MOCK_TOKEN = process.env.MOCK_INBOUND_TOKEN ?? "dev-mock-inbound-token";
const OUT_DIR = process.env.SIM_OUT ?? join(AQUI, "out");
mkdirSync(OUT_DIR, { recursive: true });

// ───────────────────────── resultados ─────────────────────────
const resultados = []; // { ola, ok, sev, id, detalle, esperado }
let olaActual = "-";
const SEV_QUE_FALLA = new Set(["CRITICO", "ALTO"]);
/** CHECK(cond, severidad, id, detalle, esperado): `detalle` es lo que se midió; `esperado`, la meta. */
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

// ───────────────────────── base y redis del stack ─────────────────────────
function psql(sql) {
  const usarHost = process.env.SIM_PSQL;
  const args = usarHost
    ? ["-h", process.env.SIM_PG_HOST ?? "localhost", "-p", process.env.SIM_PG_PORT ?? "5433", "-U", "postgres", "-d", PG_DB, "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql]
    : ["exec", "-i", PG_CONTAINER, "psql", "-U", "postgres", "-d", PG_DB, "-t", "-A", "-v", "ON_ERROR_STOP=1", "-c", sql];
  try {
    return execFileSync(usarHost ? usarHost : "docker", args, { encoding: "utf8", env: { ...process.env, PGPASSWORD: process.env.SIM_PG_PASSWORD ?? "postgres" }, maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch (e) {
    throw new Error(`psql falló: ${sql.slice(0, 120)} → ${String(e.stderr || e.message).slice(0, 300)}`);
  }
}
const psqlNum = (sql) => Number(psql(sql) || 0);
const psqlFilas = (sql) => psql(sql).split("\n").filter(Boolean).map((l) => l.split("|"));
function redis(...args) {
  const usarHost = process.env.SIM_REDIS_CLI;
  try {
    return execFileSync(usarHost ? usarHost : "docker", usarHost ? args : ["exec", "-i", REDIS_CONTAINER, "redis-cli", ...args], { encoding: "utf8" }).trim();
  } catch (e) {
    return `ERR:${String(e.message).slice(0, 120)}`;
  }
}
/** Borra los contadores de antiabuso del registro/login (una sola IP da de alta decenas de cuentas). */
function limpiarRateLimits() {
  if (process.env.SIM_REDIS_CLI) return;
  try {
    execFileSync("docker", ["exec", "-i", REDIS_CONTAINER, "sh", "-c", "redis-cli --scan --pattern 'rl:*' | xargs -r redis-cli del >/dev/null"], { encoding: "utf8" });
  } catch {
    /* sin rate limits que borrar */
  }
}

// ───────────────────────── http ─────────────────────────
let ORIGIN = process.env.SIM_ORIGIN_CV ?? null;
async function http(method, path, { token, origin = ORIGIN, body, headers = {} } = {}) {
  for (let a = 1; ; a++) {
    try {
      const t0 = Date.now();
      const res = await fetch(`${API}${path}`, {
        method,
        headers: { "content-type": "application/json", ...(origin ? { Origin: origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
      });
      const ms = Date.now() - t0;
      const texto = await res.text();
      let data = null;
      try {
        data = JSON.parse(texto);
      } catch {
        data = texto;
      }
      return { status: res.status, data, ms, headers: res.headers };
    } catch (e) {
      // Un corte del port-proxy de Windows NO es un rechazo de la API: se reintenta.
      if (a >= 4) return { status: 599, data: String(e.cause?.code ?? e.message), ms: 0, headers: new Headers() };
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
      messages: [{ from: phone, id: wamid ?? `wamid.pre.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
    } }] }],
  };
}
async function inbound(slug, phone, text, wamid) {
  const r = await http("POST", "/webhooks/whatsapp", { origin: null, body: inboundPayload(slug, phone, text, wamid), headers: { "x-conversia-mock-token": MOCK_TOKEN } });
  return r.status;
}

/** Corre `fn` sobre `items` con a lo más `n` a la vez. */
async function enParalelo(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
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
  console.log(`  stack: API ${API} · base ${db}`);
}

/**
 * La marca se resuelve por el Origin (`brandFromOrigin`). El stack puede estar levantado con
 * `WEB_URL_CONVERSIA=http://localhost:3002` (el de fábrica) o con `https://app.conversia.cl`
 * (el de la regresión de marca de sim250). Se prueba cuál da «conversia» con una cuenta sonda.
 */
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
    email: `${etiqueta}@prelanz.sim.test`,
    password: `Prelanz-${etiqueta.slice(-6)}-A1x!`,
    name: `Dueño ${etiqueta}`,
    organizationName: `PRE ${etiqueta}`,
    country: "CL",
    vertical,
    phone: "+56912345678",
    whatsappConsent: true,
  };
}

/**
 * Crea una org de prueba de marca Conversia por `/auth/register`, con su asistente publicado y
 * un canal MOCK (el slug enruta los inbound del webhook mock). Devuelve { orgId, slug, token, agentId }.
 */
async function crearOrg(etiqueta, vertical = "barberia") {
  limpiarRateLimits();
  const r = await http("POST", "/auth/register", { body: datosDeRegistro(etiqueta, vertical) });
  if (r.status >= 300 || !r.data?.token) throw new Error(`registro ${etiqueta}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  const orgId = r.data.organizationId;
  const token = r.data.token;
  const slug = psql(`SELECT slug FROM organizations WHERE id=${sqlStr(orgId)};`);
  // Asistente publicado (el primero del paquete del rubro) y activo.
  psql(`UPDATE agent_versions SET status='PUBLISHED', published_at=now() WHERE id=(SELECT v.id FROM agent_versions v JOIN agents a ON a.id=v.agent_id WHERE a.organization_id=${sqlStr(orgId)} AND a.deleted_at IS NULL ORDER BY v.created_at ASC LIMIT 1);`);
  psql(`UPDATE agents SET active=true, current_version_id=(SELECT v.id FROM agent_versions v WHERE v.agent_id=agents.id AND v.status='PUBLISHED' ORDER BY v.created_at ASC LIMIT 1) WHERE organization_id=${sqlStr(orgId)} AND deleted_at IS NULL AND current_version_id IS NULL;`);
  const agentId = psql(`SELECT id FROM agents WHERE organization_id=${sqlStr(orgId)} AND deleted_at IS NULL AND current_version_id IS NOT NULL ORDER BY created_at ASC LIMIT 1;`);
  if (!agentId) throw new Error(`org ${slug}: sin agente publicado`);
  const ch = await http("POST", "/channels", { token, body: { type: "MOCK", name: `Canal ${etiqueta}`, defaultAgentId: agentId } });
  if (ch.status >= 300) throw new Error(`org ${slug}: no se pudo crear el canal MOCK (HTTP ${ch.status} ${JSON.stringify(ch.data).slice(0, 160)})`);
  return { etiqueta, orgId, slug, token, agentId, channelId: ch.data?.id ?? null };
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

/**
 * Login del super admin de la marca Conversia. Lo crea en el stack copiando el de TuBot del
 * seed y, como el stack corre con NODE_ENV=production y ahí el 2FA es obligatorio, le activa uno
 * con un secreto NUEVO en cada corrida (no queda ninguno escrito en el repo).
 */
async function loginSuperAdmin() {
  const envSim = readFileSync(join(AQUI, ".env.sim"), "utf8");
  const pass = /^PLATFORM_ADMIN_PASSWORD=(.*)$/m.exec(envSim)?.[1]?.trim();
  if (!pass) throw new Error("no encontré PLATFORM_ADMIN_PASSWORD en tools/sim/.env.sim");
  const email = process.env.PLATFORM_ADMIN_EMAIL ?? "superadmin@conversia.local";
  psql(
    `INSERT INTO platform_admins (id, email, brand, name, password_hash, role, created_at, updated_at)
     SELECT 'pa_prelanz_conversia', email, 'conversia', name, password_hash, 'owner', now(), now()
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

// ═════════════════════════ E1 — créditos: modelo sin tarifa ═════════════════════════
/**
 * 20 orgs; a 10 se les pone por BD el modelo `gpt-4o-mini-typo` en el asistente publicado y a
 * 10 se las deja en `gpt-4o-mini`. 30 inbounds a cada una (600 turnos), de contactos distintos
 * para que cada uno sea un turno (una ráfaga del mismo contacto se agrupa en uno solo).
 */
async function e1() {
  console.log("\n== E1 — un modelo sin tarifa NO cuesta 50 créditos por respuesta ==");
  const N_ORGS = Number(process.env.E1_ORGS ?? 20);
  const N_IN = Number(process.env.E1_INBOUNDS ?? 30);
  const TYPO = "gpt-4o-mini-typo";
  const stamp = Date.now().toString(36);

  const orgs = [];
  for (let k = 0; k < N_ORGS; k++) orgs.push(await crearOrg(`e1-${stamp}-${k}`, ["barberia", "dental", "estetica", "generico"][k % 4]));
  const typo = orgs.slice(0, N_ORGS / 2);
  const normal = orgs.slice(N_ORGS / 2);
  for (const o of typo) {
    psql(`UPDATE agent_versions SET config = jsonb_set(coalesce(config,'{}'::jsonb), '{model}', to_jsonb(${sqlStr(TYPO)}::text)) WHERE agent_id=${sqlStr(o.agentId)};`);
  }
  for (const o of normal) {
    psql(`UPDATE agent_versions SET config = jsonb_set(coalesce(config,'{}'::jsonb), '{model}', to_jsonb('gpt-4o-mini'::text)) WHERE agent_id=${sqlStr(o.agentId)};`);
  }
  console.log(`  ${typo.length} orgs con «${TYPO}» · ${normal.length} con gpt-4o-mini · ${N_IN} inbounds por org`);

  // Intercalado: las dos mitades reciben a la vez, así el p95 de una y otra se mide bajo la misma carga.
  const envios = [];
  const nonce = String(Date.now()).slice(-4); // contactos nuevos en cada corrida
  orgs.forEach((o, k) => (o.idx = k));
  for (let c = 0; c < N_IN; c++) for (const o of orgs) envios.push({ o, phone: `569${nonce}${String(o.idx).padStart(2, "0")}${String(c).padStart(3, "0")}` });
  const t0 = Date.now();
  const estados = await enParalelo(envios, 20, ({ o, phone }) => inbound(o.slug, phone, "Hola, ¿tienen horas esta semana?"));
  const aceptados = estados.filter((s) => s >= 200 && s < 300).length;
  console.log(`  ${aceptados}/${envios.length} inbounds aceptados en ${((Date.now() - t0) / 1000) | 0}s`);
  const ids = orgs.map((o) => o.orgId);
  await esperarQuieto(`SELECT count(*) FROM conversation_credit_ledger WHERE reason='ai_credit_debit' AND organization_id IN ${sqlIn(ids)};`, { etiqueta: "débitos e1" });

  const debitos = (grupo) =>
    psqlFilas(`SELECT delta, count(*) FROM conversation_credit_ledger WHERE reason='ai_credit_debit' AND organization_id IN ${sqlIn(grupo.map((o) => o.orgId))} GROUP BY delta ORDER BY delta;`).map(([d, n]) => ({ delta: Number(d), n: Number(n) }));
  const dTypo = debitos(typo);
  const dNormal = debitos(normal);
  const nTypo = dTypo.reduce((a, d) => a + d.n, 0);
  const nNormal = dNormal.reduce((a, d) => a + d.n, 0);
  const peorTypo = Math.min(0, ...dTypo.map((d) => d.delta));
  const esperadoTurnos = typo.length * N_IN;
  CHECK(nTypo >= esperadoTurnos * 0.95, "CRITICO", "e1-hay-turnos-cobrados", `${nTypo} débitos en las orgs con typo (de ${esperadoTurnos} turnos)`, `≥ ${Math.ceil(esperadoTurnos * 0.95)} (si no hay turnos, el resto no prueba nada)`);
  CHECK(peorTypo >= -4, "CRITICO", "e1-sin-debitos-premium", `peor débito en orgs con typo: ${peorTypo} (distribución ${JSON.stringify(dTypo)})`, "ningún delta < −4 (antes −50 por turno)");
  const mismaTarifa = JSON.stringify(dTypo.map((d) => d.delta)) === JSON.stringify(dNormal.map((d) => d.delta));
  CHECK(mismaTarifa && nNormal >= normal.length * N_IN * 0.95, "CRITICO", "e1-misma-tarifa-en-ambos-grupos", `typo ${JSON.stringify(dTypo)} · normal ${JSON.stringify(dNormal)}`, "cada turno del mock cobra lo mismo en los dos grupos");

  // Excepciones: una por org con typo (dedupe por org+modelo), crítica; ninguna en las normales.
  const exc = psqlFilas(`SELECT organization_id, severity, count(*) FROM platform_exceptions WHERE type='modelo_sin_peso_de_credito' AND organization_id IN ${sqlIn(ids)} GROUP BY organization_id, severity;`);
  const porOrg = new Map(exc.map(([org, sev, n]) => [org, { sev, n: Number(n) }]));
  const typoOk = typo.every((o) => porOrg.get(o.orgId)?.n === 1 && porOrg.get(o.orgId)?.sev === "critical");
  const normalLimpias = normal.every((o) => !porOrg.has(o.orgId));
  CHECK(typoOk && normalLimpias, "ALTO", "e1-una-excepcion-critica-por-modelo", `${exc.length} filas: ${JSON.stringify(exc).slice(0, 200)}`, `exactamente 1 excepción crítica por org con typo (${typo.length}) y 0 en las normales`);
  const titulo = psql(`SELECT title FROM platform_exceptions WHERE type='modelo_sin_peso_de_credito' AND organization_id=${sqlStr(typo[0].orgId)} LIMIT 1;`);
  CHECK(titulo === `Agente respondiendo con un modelo sin tarifa: ${TYPO} (org ${typo[0].slug})`, "MEDIO", "e1-titulo-de-la-excepcion", titulo, `Agente respondiendo con un modelo sin tarifa: ${TYPO} (org ${typo[0].slug})`);

  // El Super Admin rechaza el modelo fuera de la política: 20 de 20.
  const sa = await loginSuperAdmin();
  const destino = normal[0];
  const intentos = await enParalelo(Array.from({ length: 20 }, (_, k) => k), 5, () =>
    http("POST", `/platform/organizations/${destino.orgId}/agents/${destino.agentId}/model`, { token: sa, body: { model: TYPO } }),
  );
  const rechazos = intentos.filter((r) => r.status === 400 && String(r.data?.message ?? "").startsWith(`Modelo "${TYPO}" sin peso de créditos`)).length;
  CHECK(rechazos === 20, "ALTO", "e1-superadmin-rechaza-typo", `${rechazos}/20 con 400 y el mensaje (estados ${[...new Set(intentos.map((r) => r.status))].join(",")})`, "20/20 → 400");
  const bueno = await http("POST", `/platform/organizations/${destino.orgId}/agents/${destino.agentId}/model`, { token: sa, body: { model: "gpt-4o-mini" } });
  CHECK(bueno.status >= 200 && bueno.status < 300, "ALTO", "e1-superadmin-acepta-modelo-valido", `gpt-4o-mini → ${bueno.status}`, "200");
  const orgTypo = await http("POST", `/platform/organizations/${destino.orgId}/config`, { token: sa, body: { ai: { model: TYPO } } });
  CHECK(orgTypo.status === 400, "ALTO", "e1-superadmin-rechaza-typo-en-la-org", `config ai.model=${TYPO} → ${orgTypo.status}`, "400");

  // Rendimiento: el p95 del turno (inbound → primera respuesta) con typo no empeora más de 5 %
  // contra el grupo normal medido EN LA MISMA CORRIDA y bajo la misma carga (envíos intercalados).
  const latencias = (grupo) =>
    psql(
      `SELECT round(extract(epoch FROM (min(o.created_at) - i.created_at)) * 1000)::int
         FROM messages i JOIN messages o ON o.conversation_id=i.conversation_id AND o.direction='OUTBOUND' AND o.created_at >= i.created_at
        WHERE i.direction='INBOUND' AND i.organization_id IN ${sqlIn(grupo.map((x) => x.orgId))}
        GROUP BY i.id, i.created_at;`,
    ).split("\n").filter(Boolean).map(Number);
  const lT = latencias(typo);
  const lN = latencias(normal);
  const pT = p95(lT);
  const pN = p95(lN);
  const margen = Math.max(pN * 0.05, 150); // 5 %, con un piso de 150 ms para no fallar por ruido del reloj
  CHECK(pT != null && pN != null && pT <= pN + margen, "ALTO", "e1-p95-no-empeora", `p95 typo ${pT} ms (${lT.length} turnos) · normal ${pN} ms (${lN.length})`, `typo ≤ normal + máx(5 %, 150 ms) = ${pN != null ? Math.round(pN + margen) : "?"} ms`);
  writeFileSync(join(OUT_DIR, "prelanzamiento-e1.json"), JSON.stringify({ orgs: orgs.map(({ token, ...o }) => o), dTypo, dNormal, pT, pN }, null, 1));
}

// ═════════════════════════ main ═════════════════════════
const OLAS = { e1 };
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

writeFileSync(join(OUT_DIR, "prelanzamiento-resultados.json"), JSON.stringify(resultados, null, 1));
const fallas = resultados.filter((r) => !r.ok && SEV_QUE_FALLA.has(r.sev));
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
process.exitCode = fallas.length || error ? 1 : 0;
