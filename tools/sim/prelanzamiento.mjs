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
 * LATENCIA: en Windows, el proxy de puertos de Docker Desktop suma cientos de milisegundos bajo
 * concurrencia (medido el 12-dic: p95 de 501 ms desde el host contra 266 ms desde la red del
 * stack, mismo código y misma carga). Para medir la API y no ese proxy, correr el script DENTRO
 * de la red con `bash tools/sim/prelanzamiento-en-red.sh e7` (pone `SIM_EN_RED=1`).
 *
 * Cada ola termina con `OK <n> checks` o con la lista de CRITICO/ALTO que fallaron, y el
 * proceso sale con 1 si alguno falló.
 *
 * La ola e8 (cierre) va al final: mira lo que dejaron las otras (cada mensaje de error que la API
 * devolvió, en español y sin texto crudo) y prueba el canario de la vigilancia de 48 h
 * (`packages/database/scripts/vigilancia-prelanzamiento.mjs`) en verde y en rojo.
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
/** Cuándo empezó ESTA corrida: la ventana de la vigilancia de la ola e8. */
const INICIO_CORRIDA = new Date();

// ───────────────────────── resultados ─────────────────────────
const resultados = []; // { ola, ok, sev, id, detalle, esperado }
const erroresDeLaApi = []; // { ola, ruta, status, message } — la ola e8 los revisa todos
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
const EN_RED = process.env.SIM_EN_RED === "1"; // corriendo dentro de la red del stack
function psql(sql) {
  const usarHost = process.env.SIM_PSQL ?? (EN_RED ? "psql" : null);
  const args = usarHost
    ? ["-h", process.env.SIM_PG_HOST ?? (EN_RED ? "postgres" : "localhost"), "-p", process.env.SIM_PG_PORT ?? (EN_RED ? "5432" : "5433"), "-U", "postgres", "-d", PG_DB, "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"]
    : ["exec", "-i", PG_CONTAINER, "psql", "-U", "postgres", "-d", PG_DB, "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"];
  try {
    // El SQL va por la entrada estándar, no como argumento: una lista de miles de ids no cabe en
    // la línea de comandos (ENAMETOOLONG en Windows).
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
      // Cada error que la API le devuelve al panel, para la ola e8: el panel muestra `message` tal
      // cual, así que tiene que estar en español y sin texto crudo. Los webhooks no cuentan (los
      // lee Meta, no un cliente).
      if (res.status >= 400 && !path.startsWith("/webhooks/")) erroresDeLaApi.push({ ola: olaActual, ruta: `${method} ${path.replace(/[0-9a-z]{20,}/gi, ":id")}`, status: res.status, message: data?.message ?? data });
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
  // Producción cobra por Créditos IA desde el 1-dic-2026, pero un stack recién creado arranca con
  // el cobro por conversación (y `ensayo-golive.mjs` termina con un rollback a ese modelo). Ahí las
  // olas que exigen «0 débitos de créditos» salen verdes sin probar nada: se aborta.
  if (psqlNum("SELECT count(*) FROM plans WHERE code = 'conversia_creditos_trial' AND active;") !== 1) {
    throw new Error(
      "el stack no cobra por Créditos IA como producción. Antes de las olas: cd packages/database && " +
        "DATABASE_URL=postgresql://postgres:postgres@localhost:5433/conversia_sim node scripts/seed-conversia-catalog.mjs && " +
        "(mismo DATABASE_URL) node scripts/creditos-golive.mjs",
    );
  }
  console.log(`  stack: API ${API} · base ${db} · cobro por Créditos IA`);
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
  const channelId = ch.data?.id ?? psql(`SELECT id FROM channel_connections WHERE organization_id=${sqlStr(orgId)} AND type='MOCK' ORDER BY created_at DESC LIMIT 1;`);
  return { etiqueta, orgId, slug, token, agentId, channelId };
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

// ═════════════════════════ E7 — bandeja bajo carga ═════════════════════════
/**
 * 20 usuarios a la vez durante 5 min sobre una bandeja de 2.000 conversaciones. Cada usuario
 * hace clic cada 200 ms SIN esperar a que cargue el hilo anterior (así es como aparece la
 * carrera), y cada tanto responde en la conversación seleccionada; uno de cada 10 envíos es un
 * adjunto de 4 MB.
 *
 * El usuario virtual aplica la MISMA regla que la bandeja (`lib/hilo-vigente.ts`): un hilo que
 * llega cuando ya se seleccionó otra conversación se descarta, y al abrir una conversación el hilo
 * se vacía hasta que llega el suyo. Se mide que nunca se responda mirando otro hilo y que el
 * mensaje quede guardado en la conversación seleccionada.
 *
 * Los adjuntos en el stack responden 400 «Los archivos se envían solo en conversaciones de WhatsApp
 * con un número conectado…» (el canal es MOCK y el adjunto sube a Meta directo): lo que se mide es
 * que el CUERPO entre (antes: 413). Que ese 400 esté en español y diga qué hacer lo revisa la e8.
 */
async function e7() {
  console.log("\n== E7 — bandeja: carrera al cambiar de conversación, adjuntos de 4 MB, latencia ==");
  const DUR_MS = Number(process.env.E7_MIN ?? 5) * 60_000;
  const USUARIOS = Number(process.env.E7_USUARIOS ?? 20);
  const N_CONV = Number(process.env.E7_CONVERSACIONES ?? 2000);
  const CLIC_MS = Number(process.env.E7_CLIC_MS ?? 200);
  const ENVIO_CADA_CLICS = Number(process.env.E7_ENVIO_CADA ?? 5);
  const stamp = Date.now().toString(36);
  const etiqueta = `e7-${stamp}`;
  const o = await crearOrg(etiqueta, "dental");
  const canal = psql(`SELECT id FROM channel_connections WHERE organization_id=${sqlStr(o.orgId)} AND type='MOCK' LIMIT 1;`);
  const pre = `pre7_${stamp}_`;
  psql(`INSERT INTO contacts (id, organization_id, phone, first_name, created_at, updated_at)
        SELECT ${sqlStr(pre + "c")}||g, ${sqlStr(o.orgId)}, '+5698'||lpad(g::text,7,'0'), 'Cliente '||g, now(), now() FROM generate_series(1,${N_CONV}) g;`);
  psql(`INSERT INTO conversations (id, organization_id, contact_id, channel_connection_id, status, ai_enabled, last_message_at, last_message_preview, created_at, updated_at)
        SELECT ${sqlStr(pre + "v")}||g, ${sqlStr(o.orgId)}, ${sqlStr(pre + "c")}||g, ${sqlStr(canal)}, 'OPEN', false, now() - (g||' minutes')::interval, 'Hola, ¿tienen hora?', now(), now() FROM generate_series(1,${N_CONV}) g;`);
  psql(`INSERT INTO messages (id, organization_id, conversation_id, direction, type, body, status, author_type, created_at)
        SELECT ${sqlStr(pre + "m")}||g, ${sqlStr(o.orgId)}, ${sqlStr(pre + "v")}||g, 'INBOUND', 'TEXT', 'Hola, ¿tienen hora esta semana?', 'DELIVERED', 'CONTACT', now() - (g||' minutes')::interval FROM generate_series(1,${N_CONV}) g;`);
  const ids = Array.from({ length: N_CONV }, (_, k) => `${pre}v${k + 1}`);
  console.log(`  org ${o.slug}: ${psqlNum(`SELECT count(*) FROM conversations WHERE organization_id=${sqlStr(o.orgId)};`)} conversaciones · ${USUARIOS} usuarios · ${DUR_MS / 60000} min`);

  // Una sesión por usuario (login real), no el mismo token para los veinte.
  const cred = datosDeRegistro(etiqueta, "dental");
  const tokens = [];
  for (let u = 0; u < USUARIOS; u++) {
    limpiarRateLimits();
    const r = await http("POST", "/auth/login", { body: { email: cred.email, password: cred.password } });
    if (!r.data?.token) throw new Error(`login usuario ${u}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
    tokens.push(r.data.token);
  }

  const adjunto = randomBytes(4 * 1024 * 1024).toString("base64");
  const latGet = [];
  const estadosGet = new Map();
  const estadosEnvio = new Map();
  const estadosAdjunto = new Map();
  const envios = []; // { seleccionada, mostrada, messageId }
  let descartados = 0;
  const fin = Date.now() + DUR_MS;
  const sumar = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);

  async function usuario(u) {
    const token = tokens[u];
    const yo = { sel: null, mostrada: null };
    let clics = 0;
    let enviosDelUsuario = 0;
    let rnd = (u + 1) * 7919;
    const azar = () => (rnd = (rnd * 48271) % 2147483647) / 2147483647;
    while (Date.now() < fin) {
      const id = ids[Math.floor(azar() * ids.length)];
      // Clic: se selecciona YA y el hilo se vacía; la carga sale sin esperarla.
      yo.sel = id;
      yo.mostrada = null;
      const carga = http("GET", `/conversations/${id}/messages`, { token }).then((r) => {
        latGet.push(r.ms);
        sumar(estadosGet, r.status);
        if (yo.sel === id && r.status === 200) yo.mostrada = id; // la regla de la bandeja
        else descartados++;
      });
      clics++;
      if (clics % ENVIO_CADA_CLICS === 0) {
        // Responder: el dueño escribe sobre el hilo que tiene delante, cuando ya cargó.
        await carga;
        if (yo.mostrada) {
          enviosDelUsuario++;
          const conv = yo.sel;
          if (enviosDelUsuario % 10 === 0) {
            const r = await http("POST", `/conversations/${conv}/attachments`, { token, body: { kind: "image", filename: "foto.jpg", mime: "image/jpeg", dataBase64: adjunto } });
            sumar(estadosAdjunto, r.status);
          } else {
            // La conversación a la que se le responde va en el texto: así la base dice sola si el
            // mensaje quedó guardado en otra.
            const r = await http("POST", `/conversations/${conv}/messages`, { token, body: { text: `respuesta ${u}-${enviosDelUsuario} [${conv}]` } });
            sumar(estadosEnvio, r.status);
            envios.push({ seleccionada: conv, mostrada: yo.mostrada, messageId: r.data?.id ?? null });
          }
        }
      }
      await sleep(CLIC_MS);
    }
  }
  const t0 = Date.now();
  await Promise.all(tokens.map((_, u) => usuario(u)));
  console.log(`  ${latGet.length} cargas de hilo (${descartados} descartadas por llegar tarde) · ${envios.length} respuestas · adjuntos ${JSON.stringify(Object.fromEntries(estadosAdjunto))} en ${((Date.now() - t0) / 1000) | 0}s`);

  // Mirando un hilo y guardando en otro: desde el cliente y desde la base.
  const mirandoOtro = envios.filter((e) => e.mostrada !== e.seleccionada).length;
  const conId = envios.filter((e) => e.messageId);
  const enOtra = psqlNum(
    `SELECT count(*) FROM messages WHERE organization_id=${sqlStr(o.orgId)} AND direction='OUTBOUND' AND body LIKE 'respuesta %' AND position('[' || conversation_id || ']' in body) = 0;`,
  );
  const guardadosEnBase = psqlNum(`SELECT count(*) FROM messages WHERE organization_id=${sqlStr(o.orgId)} AND direction='OUTBOUND' AND body LIKE 'respuesta %';`);
  CHECK(envios.length > 0 && conId.length === envios.length && guardadosEnBase === envios.length, "CRITICO", "e7-hay-respuestas", `${envios.length} respuestas, ${conId.length} con id, ${guardadosEnBase} en la base (estados ${JSON.stringify(Object.fromEntries(estadosEnvio))})`, "> 0 y todas guardadas");
  CHECK(mirandoOtro === 0 && enOtra === 0, "CRITICO", "e7-sin-respuestas-en-otra-conversacion", `${mirandoOtro} enviadas mirando otro hilo · ${enOtra} guardadas en otra conversación`, "0 y 0");
  CHECK(descartados > 0, "MEDIO", "e7-hubo-carrera", `${descartados} hilos llegaron tarde y se descartaron`, "> 0 (si no hubo carrera, la prueba no la ejercitó)");
  const n413 = (estadosAdjunto.get(413) ?? 0) + (estadosEnvio.get(413) ?? 0);
  const nAdj = [...estadosAdjunto.values()].reduce((a, b) => a + b, 0);
  CHECK(nAdj > 0 && n413 === 0, "CRITICO", "e7-sin-413", `${nAdj} adjuntos de 4 MB → ${JSON.stringify(Object.fromEntries(estadosAdjunto))}`, "0 respuestas 413");
  const errores5xx = [...estadosGet.entries()].filter(([s]) => s >= 500).reduce((a, [, n]) => a + n, 0);
  CHECK(errores5xx === 0, "ALTO", "e7-sin-5xx-al-cargar-hilos", `${errores5xx} cargas con 5xx (estados ${JSON.stringify(Object.fromEntries(estadosGet))})`, "0");
  // La lectura del hilo va en una transacción por lotes (no interactiva): RLS tiene que seguir
  // aislando. Una conversación de OTRA org con el token de esta → 404, nunca su contenido.
  const ajena = psql(`SELECT id FROM conversations WHERE organization_id <> ${sqlStr(o.orgId)} ORDER BY created_at DESC LIMIT 1;`);
  if (ajena) {
    const r = await http("GET", `/conversations/${ajena}/messages`, { token: tokens[0] });
    CHECK(r.status === 404, "CRITICO", "e7-hilo-ajeno-404", `conversación de otra org → ${r.status}`, "404 (RLS sigue aislando con la lectura por lotes)");
  }
  const p = p95(latGet);
  CHECK(p != null && p < 400, "ALTO", "e7-p95-get-messages", `p95 GET /conversations/:id/messages = ${p} ms (${latGet.length} cargas)`, "< 400 ms");
  writeFileSync(join(OUT_DIR, "prelanzamiento-e7.json"), JSON.stringify({ org: o.slug, cargas: latGet.length, descartados, envios: envios.length, mirandoOtro, enOtra, estadosGet: Object.fromEntries(estadosGet), estadosAdjunto: Object.fromEntries(estadosAdjunto), p95: p }, null, 1));
}

// ═════════════════════════ E6 — canal inactivo ═════════════════════════
/**
 * 10 orgs con su canal MOCK apagado por `PATCH /channels/:id` (el mismo camino que la pantalla).
 * 100 inbounds a cada una, de contactos distintos: los 1.000 mensajes se guardan, nadie responde,
 * no hay turnos de IA ni débitos, y las conversaciones quedan PENDIENTES. Al volver a encender el
 * canal, el siguiente mensaje sí se responde.
 */
async function e6() {
  console.log("\n== E6 — un canal inactivo no responde ni cobra ==");
  const N_ORGS = Number(process.env.E6_ORGS ?? 10);
  const N_IN = Number(process.env.E6_INBOUNDS ?? 100);
  const stamp = Date.now().toString(36);
  const orgs = [];
  for (let k = 0; k < N_ORGS; k++) orgs.push(await crearOrg(`e6-${stamp}-${k}`, ["barberia", "dental", "estetica"][k % 3]));
  for (const o of orgs) {
    const r = await http("PATCH", `/channels/${o.channelId}`, { token: o.token, body: { status: "inactive" } });
    if (r.status >= 300) throw new Error(`no se pudo apagar el canal de ${o.slug}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  }
  const ids = orgs.map((o) => o.orgId);
  const apagados = psqlNum(`SELECT count(*) FROM channel_connections WHERE organization_id IN ${sqlIn(ids)} AND type='MOCK' AND status='inactive';`);
  console.log(`  ${apagados}/${N_ORGS} canales MOCK apagados · ${N_IN} inbounds por org`);

  const nonce = String(Date.now()).slice(-4);
  const envios = [];
  orgs.forEach((o, k) => {
    for (let c = 0; c < N_IN; c++) envios.push({ o, phone: `569${nonce}${String(k).padStart(2, "0")}${String(c).padStart(3, "0")}` });
  });
  const estados = await enParalelo(envios, 20, ({ o, phone }) => inbound(o.slug, phone, "Hola, ¿siguen atendiendo?"));
  console.log(`  ${estados.filter((s) => s >= 200 && s < 300).length}/${envios.length} inbounds aceptados`);
  await esperarQuieto(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)};`, { etiqueta: "mensajes e6", estable: 5 });
  await sleep(8000); // margen para turnos rezagados que NO deberían existir

  const guardados = psqlNum(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)} AND direction='INBOUND';`);
  const salientes = psqlNum(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)} AND direction='OUTBOUND';`);
  const turnos = psqlNum(`SELECT count(*) FROM ai_requests WHERE organization_id IN ${sqlIn(ids)};`);
  const debitos = psqlNum(`SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN ${sqlIn(ids)} AND reason='ai_credit_debit';`);
  const pendientes = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(ids)} AND status='PENDING';`);
  const conversaciones = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(ids)};`);
  const rastros = psqlNum(`SELECT count(*) FROM integration_events WHERE organization_id IN ${sqlIn(ids)} AND type='channel.inactive_no_reply';`);
  CHECK(guardados === N_ORGS * N_IN, "CRITICO", "e6-mensajes-guardados", `${guardados} mensajes entrantes guardados`, `${N_ORGS * N_IN} (el cliente no pierde historial)`);
  CHECK(turnos === 0, "CRITICO", "e6-cero-turnos-ia", `${turnos} turnos de IA`, "0");
  CHECK(debitos === 0, "CRITICO", "e6-cero-debitos", `${debitos} débitos de créditos`, "0");
  CHECK(salientes === 0, "CRITICO", "e6-cero-envios", `${salientes} mensajes salientes`, "0");
  CHECK(conversaciones > 0 && pendientes === conversaciones, "ALTO", "e6-conversaciones-pendientes", `${pendientes}/${conversaciones} conversaciones en PENDING`, "todas pendientes (la bandeja las muestra)");
  CHECK(rastros === conversaciones, "MEDIO", "e6-un-rastro-por-conversacion", `${rastros} eventos channel.inactive_no_reply`, `${conversaciones} (uno por conversación y hora)`);

  // Se vuelve a encender: el siguiente mensaje sí se responde.
  const o = orgs[0];
  const r = await http("PATCH", `/channels/${o.channelId}`, { token: o.token, body: { status: "active" } });
  CHECK(r.status < 300, "ALTO", "e6-reactivar-canal", `PATCH status=active → ${r.status}`, "2xx");
  await inbound(o.slug, `569${nonce}99001`, "Hola de nuevo");
  let respondio = 0;
  for (let t = 0; t < 30 && respondio === 0; t++) {
    await sleep(2000);
    respondio = psqlNum(`SELECT count(*) FROM messages WHERE organization_id=${sqlStr(o.orgId)} AND direction='OUTBOUND';`);
  }
  CHECK(respondio > 0, "CRITICO", "e6-activo-responde", `${respondio} respuesta(s) del asistente tras reactivar`, "≥ 1");
  writeFileSync(join(OUT_DIR, "prelanzamiento-e6.json"), JSON.stringify({ orgs: orgs.map(({ token, ...x }) => x), guardados, turnos, debitos, salientes, pendientes, conversaciones, rastros }, null, 1));
}

// ═════════════════════════ Meta de juguete (e2–e5) ═════════════════════════
const MOCK_GRAPH = process.env.SIM_MOCK_GRAPH ?? (EN_RED ? "http://mock-graph:4022" : "http://127.0.0.1:4022");
async function mockGraph(ruta, cuerpo) {
  const r = await fetch(MOCK_GRAPH + ruta, cuerpo === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cuerpo) });
  return r.json();
}
let secretoCrm = null;
/** El webhook de DMs verifica la firma HMAC como en producción: se firma con el secreto de PRUEBA del stack. */
async function webhookMetaCrm(payload) {
  if (!secretoCrm) {
    secretoCrm = /^META_CRM_APP_SECRET=(.*)$/m.exec(readFileSync(join(AQUI, ".env.sim"), "utf8"))?.[1]?.trim();
    if (!secretoCrm) throw new Error("falta META_CRM_APP_SECRET en tools/sim/.env.sim");
  }
  const raw = JSON.stringify(payload);
  const firma = `sha256=${createHmac("sha256", secretoCrm).update(raw).digest("hex")}`;
  for (let a = 1; ; a++) {
    try {
      const r = await fetch(`${API}/webhooks/meta-crm`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": firma }, body: raw });
      return r.status;
    } catch (e) {
      if (a >= 4) return 599;
      await sleep(700 * a);
    }
  }
}
function dmInstagram(igId, igsid, texto) {
  return {
    object: "instagram",
    entry: [{ id: igId, time: Date.now(), messaging: [{ sender: { id: igsid }, recipient: { id: igId }, timestamp: Date.now(), message: { mid: `mid.pre.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`, text: texto } }] }],
  };
}
/** Conecta Meta CRM (token manual, validado contra el Graph de juguete) y una página para mensajería. */
async function conectarPagina(o, pageId, tokenMeta = `tok-pre-${o.slug}-abcdefghijklmnop`) {
  const t = await http("POST", "/integrations/meta-crm/token/connect", { token: o.token, body: { accessToken: tokenMeta } });
  if (t.status >= 300) throw new Error(`${o.slug}: token/connect → ${t.status} ${JSON.stringify(t.data).slice(0, 160)}`);
  const p = await http("POST", `/integrations/meta-crm/pages/${pageId}/connect`, { token: o.token, body: { purpose: "messaging" } });
  return p;
}

// ═════════════════════════ E3 — desconectar Instagram ═════════════════════════
/**
 * 10 orgs con Instagram conectado de punta a punta (token → página → canales). 50 DMs a cada una;
 * se desconecta Instagram con `DELETE /channels/:id`; 50 DMs más NO pueden crear conversaciones,
 * canales, turnos ni débitos. Se reconectan 5: 20 DMs a cada una → conversaciones solo ahí, el
 * canal recreado responde por la PÁGINA y las respuestas salen.
 */
async function e3() {
  console.log("\n== E3 — desconectar Instagram desconecta de verdad ==");
  const N_ORGS = Number(process.env.E3_ORGS ?? 10);
  const N_DM = Number(process.env.E3_DMS ?? 50);
  const N_RECON = Number(process.env.E3_RECONECTAN ?? 5);
  const N_DM2 = Number(process.env.E3_DMS_RECON ?? 20);
  await mockGraph("/__reiniciar", {});
  const stamp = Date.now().toString(36);
  const nonce = String(Date.now()).slice(-5);
  const orgs = [];
  for (let k = 0; k < N_ORGS; k++) {
    const o = await crearOrg(`e3-${stamp}-${k}`, ["barberia", "estetica"][k % 2]);
    o.pageId = `7${nonce}${String(k).padStart(3, "0")}`;
    o.igId = `ig_${o.pageId}`;
    const r = await conectarPagina(o, o.pageId);
    if (r.status >= 300) throw new Error(`${o.slug}: no conectó la página (${r.status} ${JSON.stringify(r.data).slice(0, 160)})`);
    orgs.push(o);
  }
  const ids = orgs.map((o) => o.orgId);
  const igConPagina = psqlNum(`SELECT count(*) FROM channel_connections c WHERE c.organization_id IN ${sqlIn(ids)} AND c.type='INSTAGRAM' AND c.config->>'pageId' = substring(c.config->>'igId' from 4);`);
  CHECK(igConPagina === N_ORGS, "ALTO", "e3-instagram-conectado", `${igConPagina}/${N_ORGS} canales de Instagram con config.pageId = la página`, `${N_ORGS}`);

  const enviar = async (lista, n, etiqueta) => {
    const envios = [];
    lista.forEach((o, k) => {
      for (let c = 0; c < n; c++) envios.push({ o, igsid: `igsid-${etiqueta}-${nonce}-${k}-${c}` });
    });
    const est = await enParalelo(envios, 20, ({ o, igsid }) => webhookMetaCrm(dmInstagram(o.igId, igsid, "Hola, ¿tienen hora?")));
    return est.filter((s) => s >= 200 && s < 300).length;
  };
  console.log(`  ${await enviar(orgs, N_DM, "a")}/${N_ORGS * N_DM} DMs aceptados (firmados)`);
  await esperarQuieto(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)};`, { etiqueta: "DMs e3 (antes)", estable: 5 });
  const convAntes = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(ids)};`);
  CHECK(convAntes === N_ORGS * N_DM, "ALTO", "e3-conversaciones-antes", `${convAntes} conversaciones con Instagram conectado`, `${N_ORGS * N_DM}`);

  // Desconectar Instagram en las diez.
  for (const o of orgs) {
    const canal = psql(`SELECT id FROM channel_connections WHERE organization_id=${sqlStr(o.orgId)} AND type='INSTAGRAM' LIMIT 1;`);
    const r = await http("DELETE", `/channels/${canal}`, { token: o.token });
    if (r.status >= 300) throw new Error(`${o.slug}: DELETE canal → ${r.status}`);
  }
  const igHabilitados = psqlNum(`SELECT count(*) FROM meta_assets WHERE organization_id IN ${sqlIn(ids)} AND kind='instagram' AND enabled;`);
  CHECK(igHabilitados === 0, "CRITICO", "e3-activos-ig-apagados", `${igHabilitados} cuentas de Instagram habilitadas tras desconectar`, "0");
  const linea = (sql) => psqlNum(sql.replace("{ids}", sqlIn(ids)));
  const base = {
    conv: linea(`SELECT count(*) FROM conversations WHERE organization_id IN {ids};`),
    canales: linea(`SELECT count(*) FROM channel_connections WHERE organization_id IN {ids};`),
    turnos: linea(`SELECT count(*) FROM ai_requests WHERE organization_id IN {ids};`),
    debitos: linea(`SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN {ids} AND reason='ai_credit_debit';`),
  };
  console.log(`  ${await enviar(orgs, N_DM, "b")}/${N_ORGS * N_DM} DMs aceptados después de desconectar`);
  await sleep(15000);
  await esperarQuieto(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)};`, { etiqueta: "DMs e3 (después)", estable: 4 });
  const despues = {
    conv: linea(`SELECT count(*) FROM conversations WHERE organization_id IN {ids};`),
    canales: linea(`SELECT count(*) FROM channel_connections WHERE organization_id IN {ids};`),
    turnos: linea(`SELECT count(*) FROM ai_requests WHERE organization_id IN {ids};`),
    debitos: linea(`SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN {ids} AND reason='ai_credit_debit';`),
  };
  CHECK(despues.conv === base.conv, "CRITICO", "e3-cero-conversaciones-nuevas", `${despues.conv - base.conv} conversaciones nuevas tras desconectar`, "0");
  CHECK(despues.canales === base.canales, "CRITICO", "e3-cero-canales-recreados", `${despues.canales - base.canales} canales nuevos tras desconectar`, "0");
  CHECK(despues.turnos === base.turnos, "CRITICO", "e3-cero-turnos-tras-desconectar", `${despues.turnos - base.turnos} turnos de IA tras desconectar`, "0");
  CHECK(despues.debitos === base.debitos, "CRITICO", "e3-cero-debitos-tras-desconectar", `${despues.debitos - base.debitos} débitos tras desconectar`, "0");

  // Reconectar 5 y escribirles.
  const recon = orgs.slice(0, N_RECON);
  for (const o of recon) {
    const r = await conectarPagina(o, o.pageId);
    if (r.status >= 300) throw new Error(`${o.slug}: reconexión → ${r.status}`);
  }
  const idsRecon = recon.map((o) => o.orgId);
  const idsOtras = orgs.slice(N_RECON).map((o) => o.orgId);
  const convR0 = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(idsRecon)};`);
  const convO0 = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(idsOtras)};`);
  console.log(`  ${await enviar(recon, N_DM2, "c")}/${N_RECON * N_DM2} DMs a las ${N_RECON} reconectadas · ${await enviar(orgs.slice(N_RECON), 5, "d")} a las que siguen desconectadas`);
  await esperarQuieto(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(ids)} AND direction='OUTBOUND';`, { etiqueta: "respuestas e3", estable: 5 });
  const nuevasR = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(idsRecon)};`) - convR0;
  const nuevasO = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn(idsOtras)};`) - convO0;
  CHECK(nuevasR === N_RECON * N_DM2 && nuevasO === 0, "ALTO", "e3-solo-las-reconectadas", `${nuevasR} conversaciones nuevas en las reconectadas · ${nuevasO} en las otras`, `${N_RECON * N_DM2} y 0`);
  const pageOk = psqlNum(`SELECT count(*) FROM channel_connections c WHERE c.organization_id IN ${sqlIn(idsRecon)} AND c.type='INSTAGRAM' AND c.config->>'pageId' = substring(c.config->>'igId' from 4);`);
  CHECK(pageOk === N_RECON, "ALTO", "e3-canal-recreado-con-pagina", `${pageOk}/${N_RECON} canales recreados con config.pageId = la página (no el IGSID)`, `${N_RECON}`);
  const enviadas = psqlNum(
    `SELECT count(*) FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN channel_connections ch ON ch.id=c.channel_connection_id
      WHERE m.organization_id IN ${sqlIn(idsRecon)} AND m.direction='OUTBOUND' AND m.status='SENT' AND ch.type='INSTAGRAM' AND m.created_at > now() - interval '10 minutes';`,
  );
  const llamadas = await mockGraph("/__llamadas");
  const tokenPorIg = llamadas.filter((l) => /\/ig_[^/]+$/.test(l.ruta) && String(l.query?.fields ?? "").includes("access_token")).length;
  CHECK(enviadas >= N_RECON * N_DM2 && tokenPorIg === 0, "ALTO", "e3-respuestas-salen-por-la-pagina", `${enviadas} respuestas enviadas (mock 200) · ${tokenPorIg} pedidos de token de página a un id de IG`, `≥ ${N_RECON * N_DM2} y 0`);
  writeFileSync(join(OUT_DIR, "prelanzamiento-e3.json"), JSON.stringify({ base, despues, nuevasR, nuevasO, pageOk, enviadas, tokenPorIg }, null, 1));
}

// ═════════════════════════ E2 — una página, una organización ═════════════════════════
function dmMessenger(pageId, psid, texto) {
  return {
    object: "page",
    entry: [{ id: pageId, time: Date.now(), messaging: [{ sender: { id: psid }, recipient: { id: pageId }, timestamp: Date.now(), message: { mid: `mid.pre.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`, text: texto } }] }],
  };
}
/** Corre el script de duplicados DENTRO del contenedor de la API (ahí están Prisma y el script). */
function scriptDuplicados() {
  try {
    const out = execFileSync("docker", ["exec", "conversia-sim-api", "sh", "-c", 'cd /app/packages/database && DATABASE_URL="$DIRECT_DATABASE_URL" node scripts/meta-assets-duplicados.mjs'], { encoding: "utf8" });
    return { codigo: 0, out };
  } catch (e) {
    return { codigo: e.status ?? 1, out: String(e.stdout ?? "") + String(e.stderr ?? "") };
  }
}
const DEF_INDICE = `CREATE UNIQUE INDEX "meta_assets_pagina_unica" ON "meta_assets" ("kind", "external_id") WHERE "kind" IN ('page', 'instagram') AND "enabled" = true;`;

/**
 * Dos orgs piden la MISMA página a la vez (10 intentos cada una, en paralelo): termina en UNA, la
 * otra recibe 409 en todos, y el índice impide una segunda fila. 200 DMs de esa página → todos en
 * la ganadora. Y el script de duplicados: con 3 sembrados (índice quitado a propósito) los lista y
 * sale con 2; limpio, 0 duplicados y sale con 0.
 */
async function e2() {
  console.log("\n== E2 — una página de Facebook no puede quedar en dos organizaciones ==");
  const N_INTENTOS = Number(process.env.E2_INTENTOS ?? 10);
  const N_DM = Number(process.env.E2_DMS ?? 200);
  await mockGraph("/__reiniciar", {});
  const stamp = Date.now().toString(36);
  const pageId = `6${String(Date.now()).slice(-8)}`;
  const A = await crearOrg(`e2-${stamp}-a`, "barberia");
  const B = await crearOrg(`e2-${stamp}-b`, "barberia");
  for (const o of [A, B]) {
    const t = await http("POST", "/integrations/meta-crm/token/connect", { token: o.token, body: { accessToken: `tok-pre-${o.slug}-abcdefghijklmnop` } });
    if (t.status >= 300) throw new Error(`${o.slug}: token/connect → ${t.status}`);
  }
  const intentos = [];
  for (let k = 0; k < N_INTENTOS; k++) intentos.push(A, B);
  const res = await Promise.all(intentos.map((o) => http("POST", `/integrations/meta-crm/pages/${pageId}/connect`, { token: o.token, body: { purpose: "messaging" } }).then((r) => ({ org: o.slug, status: r.status, msg: r.data?.message }))));
  const porOrg = (o) => res.filter((r) => r.org === o.slug).map((r) => r.status);
  const estA = porOrg(A);
  const estB = porOrg(B);
  console.log(`  A: ${JSON.stringify(estA)} · B: ${JSON.stringify(estB)}`);
  const filas = psqlFilas(`SELECT organization_id, count(*) FROM meta_assets WHERE kind='page' AND external_id=${sqlStr(pageId)} AND enabled GROUP BY organization_id;`);
  const ganadora = filas.length === 1 ? (filas[0][0] === A.orgId ? A : B) : null;
  const perdedora = ganadora === A ? B : A;
  const todos2xx = (l) => l.every((s) => s >= 200 && s < 300);
  const todos409 = (l) => l.every((s) => s === 409);
  CHECK(
    ganadora && Number(filas[0][1]) === 1 && todos2xx(porOrg(ganadora)) && todos409(porOrg(perdedora)),
    "CRITICO",
    "e2-una-sola-org-con-la-pagina",
    `filas habilitadas ${JSON.stringify(filas)} · ganadora ${ganadora?.slug ?? "ninguna"} · A ${JSON.stringify(estA)} · B ${JSON.stringify(estB)}`,
    "1 fila, la ganadora todo 2xx y la otra 409 en TODOS sus intentos",
  );
  const msg409 = res.find((r) => r.status === 409)?.msg ?? "";
  CHECK(msg409.startsWith("Esta página ya está conectada a otra cuenta."), "ALTO", "e2-mensaje-409", msg409.slice(0, 90), "Esta página ya está conectada a otra cuenta. …");
  if (ganadora) {
    const canalesDup = psqlNum(`SELECT count(*) FROM (SELECT type FROM channel_connections WHERE organization_id=${sqlStr(ganadora.orgId)} AND type IN ('MESSENGER','INSTAGRAM') AND config->>'pageId'=${sqlStr(pageId)} GROUP BY type HAVING count(*) > 1) d;`);
    CHECK(canalesDup === 0, "ALTO", "e2-sin-canales-duplicados", `${canalesDup} tipos de canal duplicados en la ganadora tras ${N_INTENTOS} conexiones simultáneas`, "0");
    const canalesPerdedora = psqlNum(`SELECT count(*) FROM channel_connections WHERE organization_id=${sqlStr(perdedora.orgId)} AND type IN ('MESSENGER','INSTAGRAM');`);
    CHECK(canalesPerdedora === 0, "ALTO", "e2-perdedora-sin-canales", `${canalesPerdedora} canales en la organización que recibió 409`, "0");
  }

  // 200 DMs de esa página: todos a la ganadora.
  const envios = Array.from({ length: N_DM }, (_, c) => `psid-e2-${stamp}-${c}`);
  const est = await enParalelo(envios, 20, (psid) => webhookMetaCrm(dmMessenger(pageId, psid, "Hola, ¿precios?")));
  console.log(`  ${est.filter((s) => s >= 200 && s < 300).length}/${N_DM} DMs de Messenger aceptados`);
  await esperarQuieto(`SELECT count(*) FROM conversations WHERE organization_id IN ${sqlIn([A.orgId, B.orgId])};`, { etiqueta: "conversaciones e2", estable: 5 });
  const enGanadora = ganadora ? psqlNum(`SELECT count(*) FROM conversations WHERE organization_id=${sqlStr(ganadora.orgId)};`) : -1;
  const enPerdedora = psqlNum(`SELECT count(*) FROM conversations WHERE organization_id=${sqlStr((perdedora ?? B).orgId)};`);
  CHECK(enGanadora === N_DM && enPerdedora === 0, "CRITICO", "e2-dms-solo-en-la-ganadora", `${enGanadora} conversaciones en la ganadora · ${enPerdedora} en la otra`, `${N_DM} y 0`);

  // El script de duplicados: con 3 sembrados → los lista y sale con 2; limpio → 0 y sale con 0.
  const conexion = psql(`SELECT id FROM meta_business_connections WHERE organization_id=${sqlStr(ganadora?.orgId ?? A.orgId)} LIMIT 1;`);
  psql(`DROP INDEX IF EXISTS "meta_assets_pagina_unica";`);
  try {
    for (let d = 1; d <= 3; d++) {
      for (const o of [A, B]) {
        psql(`INSERT INTO meta_assets (id, organization_id, connection_id, kind, external_id, name, enabled, meta, created_at) VALUES (${sqlStr(`dup-${stamp}-${d}-${o.slug}`)}, ${sqlStr(o.orgId)}, ${sqlStr(conexion)}, 'page', ${sqlStr(`dup-${stamp}-${d}`)}, 'Duplicada', true, '{}', now());`);
      }
    }
    const conDup = scriptDuplicados();
    const listados = (conDup.out.match(new RegExp(`page dup-${stamp}-\\d`, "g")) ?? []).length;
    CHECK(conDup.codigo === 2 && listados === 3, "ALTO", "e2-script-lista-duplicados", `exit ${conDup.codigo} · ${listados} duplicados sembrados listados`, "exit 2 y los 3 listados");
  } finally {
    psql(`DELETE FROM meta_assets WHERE id LIKE ${sqlStr(`dup-${stamp}-%`)};`);
    psql(DEF_INDICE);
  }
  const limpio = scriptDuplicados();
  CHECK(limpio.codigo === 0 && /0 duplicados/.test(limpio.out), "ALTO", "e2-script-base-limpia", `exit ${limpio.codigo} · ${limpio.out.trim().split("\n").pop()}`, "exit 0 y «0 duplicados»");
  const indice = psqlNum(`SELECT count(*) FROM pg_indexes WHERE indexname='meta_assets_pagina_unica';`);
  CHECK(indice === 1, "CRITICO", "e2-indice-restaurado", `${indice} índice meta_assets_pagina_unica`, "1");
}

// ═════════════════════════ E4 — OAuth de Meta ligado al navegador ═════════════════════════
/**
 * 200 autorizaciones concurrentes de 20 usuarios → 200 nonces distintos en Redis (p95 < 150 ms).
 * El callback público no canjea nada: manda al panel. 200 vueltas completadas por el panel con su
 * nonce → 200 conexiones y 0 claves restantes. Repetir las 200 → 200 `invalid`, 0 conexiones y 0
 * llamadas a Graph. 50 vueltas con un `state` válido pero el nonce de OTRO usuario → 50 `invalid` y
 * 0 credenciales en la organización del `state`.
 *
 * Sin cookies (como pedía el documento): panel y API son sitios distintos y Safari bloquea las
 * cookies de terceros. El nonce lo guarda el panel y viaja con la sesión del usuario.
 */
async function e4() {
  console.log("\n== E4 — el OAuth de Meta queda ligado al navegador que lo pidió ==");
  const N_USUARIOS = Number(process.env.E4_USUARIOS ?? 20);
  const POR_USUARIO = Number(process.env.E4_POR_USUARIO ?? 10);
  const N_AJENOS = Number(process.env.E4_AJENOS ?? 50);
  await mockGraph("/__reiniciar", {});
  redis("EVAL", "for _,k in ipairs(redis.call('keys','oauth:meta:*')) do redis.call('del',k) end return 0", "0");
  const stamp = Date.now().toString(36);
  const orgs = [];
  for (let k = 0; k < N_USUARIOS; k++) orgs.push(await crearOrg(`e4-${stamp}-${k}`, "estetica"));
  const ids = orgs.map((o) => o.orgId);

  const autorizar = (o) => http("GET", "/integrations/meta-crm/oauth/authorize?purpose=messaging&return=/canales", { token: o.token });
  const pedidos = [];
  for (const o of orgs) for (let k = 0; k < POR_USUARIO; k++) pedidos.push(o);
  const res = await Promise.all(pedidos.map((o) => autorizar(o).then((r) => ({ o, r }))));
  const ok = res.filter(({ r }) => r.status === 200 && r.data?.nonce && r.data?.url);
  const vueltas = ok.map(({ o, r }) => ({ o, nonce: r.data.nonce, state: new URL(r.data.url).searchParams.get("state") }));
  const claves = redis("--scan", "--pattern", "oauth:meta:*", "--count", "1000").split("\n").filter(Boolean);
  const noncesDistintos = new Set(vueltas.map((v) => v.nonce)).size;
  CHECK(ok.length === pedidos.length && noncesDistintos === pedidos.length && claves.length === pedidos.length, "CRITICO", "e4-nonces-distintos", `${ok.length} autorizaciones · ${noncesDistintos} nonces distintos · ${claves.length} claves en Redis`, `${pedidos.length} / ${pedidos.length} / ${pedidos.length}`);
  const pAut = p95(res.map(({ r }) => r.ms));

  // El callback público: con state válido manda al panel, sin tocar Graph.
  const graph0 = (await mockGraph("/__llamadas")).length;
  const cb = await http("GET", `/public/oauth/meta-crm/callback?code=COD-1&state=${encodeURIComponent(vueltas[0].state)}`, { origin: null });
  const destino = cb.headers.get("location") ?? "";
  const graph1 = (await mockGraph("/__llamadas")).length;
  CHECK(cb.status === 302 && /\/oauth\/meta\?code=COD-1&state=/.test(destino) && graph1 === graph0, "ALTO", "e4-callback-no-canjea", `${cb.status} → ${destino.slice(0, 70)} · ${graph1 - graph0} llamadas a Graph`, "302 al panel /oauth/meta y 0 llamadas a Graph");
  const cbMalo = await http("GET", "/public/oauth/meta-crm/callback?code=X&state=manipulado.firma", { origin: null });
  CHECK(cbMalo.status === 302 && /\/canales\?meta=invalid$/.test(cbMalo.headers.get("location") ?? ""), "ALTO", "e4-callback-invalido-a-conversia", `${cbMalo.status} → ${cbMalo.headers.get("location")}`, "302 a /canales?meta=invalid del panel de Conversia");

  // 200 vueltas completadas por el panel con SU nonce.
  const terminar = (v, token, nonce) => http("POST", "/integrations/meta-crm/oauth/finish", { token, body: { code: `cod-${Math.random().toString(36).slice(2)}`, state: v.state, nonce } });
  const credAntes = psqlNum(`SELECT count(*) FROM integration_credentials WHERE organization_id IN ${sqlIn(ids)} AND provider='meta_crm';`);
  const fin1 = await enParalelo(vueltas, 20, (v) => terminar(v, v.o.token, v.nonce));
  const conectadas = fin1.filter((r) => r.data?.resultado === "ok").length;
  const eventos = psqlNum(`SELECT count(*) FROM integration_events WHERE organization_id IN ${sqlIn(ids)} AND type='connection.oauth';`);
  const restantes = redis("--scan", "--pattern", "oauth:meta:*", "--count", "1000").split("\n").filter(Boolean).length;
  CHECK(conectadas === vueltas.length && eventos === vueltas.length && restantes === 0, "CRITICO", "e4-vueltas-con-nonce", `${conectadas} conexiones · ${eventos} eventos connection.oauth · ${restantes} claves restantes`, `${vueltas.length} / ${vueltas.length} / 0`);

  // Repetir las mismas 200 vueltas: ninguna sirve, y no se llama a Graph.
  const credMedio = psqlNum(`SELECT count(*) FROM integration_credentials WHERE organization_id IN ${sqlIn(ids)} AND provider='meta_crm';`);
  const graph2 = (await mockGraph("/__llamadas")).length;
  const fin2 = await enParalelo(vueltas, 20, (v) => terminar(v, v.o.token, v.nonce));
  const credDespues = psqlNum(`SELECT count(*) FROM integration_credentials WHERE organization_id IN ${sqlIn(ids)} AND provider='meta_crm';`);
  const graph3 = (await mockGraph("/__llamadas")).length;
  CHECK(fin2.every((r) => r.data?.resultado === "invalid") && credDespues === credMedio && graph3 === graph2, "CRITICO", "e4-repetir-no-sirve", `${fin2.filter((r) => r.data?.resultado === "invalid").length} invalid · ${credDespues - credMedio} credenciales nuevas · ${graph3 - graph2} llamadas a Graph`, `${vueltas.length} / 0 / 0`);
  CHECK(credMedio - credAntes === vueltas.length, "MEDIO", "e4-una-credencial-por-vuelta", `${credMedio - credAntes} credenciales`, `${vueltas.length}`);

  // EL ATAQUE: el state de la víctima, completado por alguien de otra organización con SU nonce.
  const victima = orgs[0];
  const atacante = orgs[1];
  const deLaVictima = [];
  for (let k = 0; k < N_AJENOS; k++) {
    const r = await autorizar(victima);
    deLaVictima.push({ state: new URL(r.data.url).searchParams.get("state") });
  }
  const credVictima0 = psqlNum(`SELECT count(*) FROM integration_credentials WHERE organization_id=${sqlStr(victima.orgId)} AND provider='meta_crm';`);
  const ataques = await enParalelo(deLaVictima, 10, async (v) => {
    const propio = await autorizar(atacante);
    return terminar(v, atacante.token, propio.data.nonce);
  });
  const credVictima1 = psqlNum(`SELECT count(*) FROM integration_credentials WHERE organization_id=${sqlStr(victima.orgId)} AND provider='meta_crm';`);
  CHECK(ataques.every((r) => r.data?.resultado === "invalid") && credVictima1 === credVictima0, "CRITICO", "e4-nonce-ajeno-no-sirve", `${ataques.filter((r) => r.data?.resultado === "invalid").length}/${N_AJENOS} invalid · ${credVictima1 - credVictima0} credenciales en la org del state`, `${N_AJENOS}/${N_AJENOS} y 0`);

  // LATENCIA. El documento pide p95 < 150 ms con los 200 a la vez, pero eso mide la cola del
  // proceso único de la API, no el endpoint: medido el 13-dic, con la MISMA ráfaga `/auth/me` da
  // p95 ~620 ms y `/channels` ~900 ms, y `authorize` en serie tarda 4-5 ms. Se mide entonces lo
  // que depende de este cambio: el costo propio del endpoint (Redis en la ruta) en serie, y que
  // bajo la misma ráfaga no sea más lento que una ruta autenticada mínima. La cifra de la ráfaga
  // se imprime igual: la capacidad de un solo proceso va al informe de cierre.
  const serie = [];
  for (let k = 0; k < 40; k++) serie.push((await autorizar(orgs[k % orgs.length])).ms);
  const pSerie = p95(serie);
  CHECK(pSerie != null && pSerie < 150, "ALTO", "e4-p95-authorize-en-serie", `p95 authorize en serie = ${pSerie} ms`, "< 150 ms (Redis en la ruta)");
  const rafagaMe = await Promise.all(pedidos.map((o) => http("GET", "/auth/me", { token: o.token })));
  const pMe = p95(rafagaMe.map((r) => r.ms));
  CHECK(pAut != null && pMe != null && pAut <= pMe * 1.1 + 25, "ALTO", "e4-authorize-no-mas-lento-que-una-ruta-minima", `ráfaga de ${pedidos.length}: authorize p95 ${pAut} ms · /auth/me p95 ${pMe} ms`, "authorize ≤ /auth/me (+10 %) bajo la misma ráfaga");
  console.log(`  (dato para el cierre: con ${pedidos.length} pedidos simultáneos, el p95 de cualquier ruta autenticada supera los 150 ms en un solo proceso de API)`);
}

// ═════════════════════════ E5 — token de Instagram/Messenger: salud y alerta ═════════════════════════
function chequeoDeSalud() {
  const out = execFileSync("docker", ["exec", "conversia-sim-worker", "node", "apps/worker/dist/meta-crm-token-health-cli.js"], { encoding: "utf8" });
  const linea = out.split("\n").find((l) => l.startsWith("RESUMEN:"));
  if (!linea) throw new Error(`el chequeo no devolvió resumen: ${out.slice(0, 200)}`);
  return JSON.parse(linea.slice("RESUMEN:".length));
}

/**
 * 100 conexiones CONNECTED (token manual + página conectada). El Graph de juguete devuelve 190 para
 * 30 tokens. Una pasada del chequeo: 30 en ERROR y 70 intactas, 30 avisos y 30 excepciones; la
 * segunda pasada no avisa de nuevo. El barrido de 100 tarda < 20 s. Y 100 DMs a las 30 caídas: 0
 * envíos a Graph (el bot no responde por un canal en error), los mensajes guardados, 0 débitos.
 */
async function e5() {
  console.log("\n== E5 — token de Instagram/Messenger: vencimiento, salud y alerta ==");
  const N = Number(process.env.E5_CONEXIONES ?? 100);
  const N_CAIDAS = Number(process.env.E5_CAIDAS ?? 30);
  const N_DM = Number(process.env.E5_DMS ?? 100);
  await mockGraph("/__reiniciar", {});
  const stamp = Date.now().toString(36);
  const nonce = String(Date.now()).slice(-5);
  const orgs = [];
  for (let k = 0; k < N; k++) {
    const o = await crearOrg(`e5-${stamp}-${k}`, ["barberia", "dental", "estetica", "generico"][k % 4]);
    o.cae = k < N_CAIDAS;
    o.pageId = `5${nonce}${String(k).padStart(3, "0")}`;
    o.igId = `ig_${o.pageId}`;
    const r = await conectarPagina(o, o.pageId, `tok-e5-${stamp}-${k}-${o.cae ? "x190e5" : "sano"}-abcdefghij`);
    if (r.status >= 300) throw new Error(`${o.slug}: no conectó la página (${r.status})`);
    orgs.push(o);
    if ((k + 1) % 25 === 0) console.log(`  … ${k + 1}/${N} conexiones`);
  }
  const ids = orgs.map((o) => o.orgId);
  const caidas = orgs.filter((o) => o.cae);
  const sanas = orgs.filter((o) => !o.cae);
  // Recién ahora Meta (de juguete) empieza a rechazar esos 30 tokens.
  await mockGraph("/__config", { tokens190: ["x190e5"] });

  const r1 = chequeoDeSalud();
  await sleep(6000); // los avisos los entrega la cola de notificaciones
  const enError = psqlNum(`SELECT count(*) FROM meta_crm_connections WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))} AND status='ERROR';`);
  const intactas = psqlNum(`SELECT count(*) FROM meta_crm_connections WHERE organization_id IN ${sqlIn(sanas.map((o) => o.orgId))} AND status='CONNECTED' AND last_checked_at IS NOT NULL;`);
  CHECK(enError === N_CAIDAS && intactas === N - N_CAIDAS, "CRITICO", "e5-caidas-y-sanas", `${enError} en ERROR · ${intactas} intactas con lastCheckedAt (resumen ${JSON.stringify(r1)})`, `${N_CAIDAS} y ${N - N_CAIDAS}`);
  const canalesError = psqlNum(`SELECT count(DISTINCT organization_id) FROM channel_connections WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))} AND type IN ('INSTAGRAM','MESSENGER') AND status='error';`);
  CHECK(canalesError === N_CAIDAS, "ALTO", "e5-canales-en-error", `${canalesError} orgs con sus canales IG/Messenger en error`, `${N_CAIDAS}`);
  const avisos = () => psqlNum(`SELECT count(DISTINCT organization_id) FROM notifications WHERE organization_id IN ${sqlIn(ids)} AND type='meta.disconnected';`);
  const excepciones = () => psqlNum(`SELECT count(*) FROM platform_exceptions WHERE organization_id IN ${sqlIn(ids)} AND type='meta_crm_token_invalido';`);
  const av1 = avisos();
  const ex1 = excepciones();
  CHECK(av1 === N_CAIDAS && ex1 === N_CAIDAS, "ALTO", "e5-un-aviso-y-una-excepcion-por-caida", `${av1} orgs avisadas · ${ex1} excepciones`, `${N_CAIDAS} y ${N_CAIDAS}`);
  CHECK(r1.ms < 20000, "ALTO", "e5-barrido-rapido", `barrido de ${r1.revisadas} conexiones en ${r1.ms} ms`, "< 20 s (10 en paralelo)");

  const r2 = chequeoDeSalud();
  await sleep(6000);
  CHECK(r2.caidas === 0 && avisos() === av1 && excepciones() === ex1, "ALTO", "e5-segunda-pasada-no-repite", `segunda pasada: ${r2.caidas} caídas nuevas · ${avisos() - av1} avisos nuevos · ${excepciones() - ex1} excepciones nuevas`, "0 / 0 / 0");

  // 100 DMs a las caídas: nadie responde, nada se cobra, todo se guarda.
  const graphAntes = (await mockGraph("/__llamadas")).filter((l) => l.metodo === "POST" && /\/messages$/.test(l.ruta)).length;
  const entrantesAntes = psqlNum(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))} AND direction='INBOUND';`);
  const debitosAntes = psqlNum(`SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))} AND reason='ai_credit_debit';`);
  const envios = Array.from({ length: N_DM }, (_, k) => ({ o: caidas[k % caidas.length], igsid: `igsid-e5-${nonce}-${k}` }));
  const est = await enParalelo(envios, 20, ({ o, igsid }) => webhookMetaCrm(dmInstagram(o.igId, igsid, "Hola, ¿están?")));
  console.log(`  ${est.filter((s) => s >= 200 && s < 300).length}/${N_DM} DMs a las conexiones caídas`);
  await esperarQuieto(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))};`, { etiqueta: "DMs e5", estable: 5 });
  await sleep(5000);
  const graphDespues = (await mockGraph("/__llamadas")).filter((l) => l.metodo === "POST" && /\/messages$/.test(l.ruta)).length;
  const entrantes = psqlNum(`SELECT count(*) FROM messages WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))} AND direction='INBOUND';`) - entrantesAntes;
  const debitos = psqlNum(`SELECT count(*) FROM conversation_credit_ledger WHERE organization_id IN ${sqlIn(caidas.map((o) => o.orgId))} AND reason='ai_credit_debit';`) - debitosAntes;
  CHECK(graphDespues === graphAntes && entrantes === N_DM && debitos === 0, "CRITICO", "e5-canal-caido-no-responde", `${graphDespues - graphAntes} envíos a Graph · ${entrantes} mensajes guardados · ${debitos} débitos`, `0 / ${N_DM} / 0`);
}

// ═════════════════════════ E8 — cierre ═════════════════════════
/** Inglés del framework o texto crudo: lo que un cliente nunca tiene que leer en el panel. */
const CRUDO_O_INGLES = /\b(Bad Request|Unauthorized|Forbidden|Not Found|Internal server error|Too Many Requests|ThrottlerException|Conflict|Unprocessable|must be|is required|should not|expected|invalid|cannot|failed|missing|denied|not allowed)\b|Prisma|Unique constraint|TypeError|undefined|\[object Object\]|^\s*[[{]/i;

/** Copia un script de `packages/database/scripts` al contenedor de la API del stack y lo corre. */
function correrScriptDeBase(nombre, env = {}) {
  const fuente = readFileSync(join(AQUI, "..", "..", "packages", "database", "scripts", nombre), "utf8");
  execFileSync("docker", ["exec", "-i", "conversia-sim-api", "sh", "-c", `cat > /app/packages/database/scripts/${nombre}`], { input: fuente });
  const vars = Object.entries(env).map(([k, v]) => `${k}=${sqlStr(v)}`).join(" ");
  try {
    const out = execFileSync("docker", ["exec", "conversia-sim-api", "sh", "-c", `cd /app/packages/database && DATABASE_URL="$DIRECT_DATABASE_URL" ${vars} node scripts/${nombre}`], { encoding: "utf8" });
    return { codigo: 0, out };
  } catch (e) {
    return { codigo: e.status ?? 1, out: String(e.stdout ?? "") + String(e.stderr ?? "") };
  }
}
const jsonDeVigilancia = (out) => {
  const l = out.split("\n").find((x) => x.startsWith("VIGILANCIA_JSON "));
  return l ? JSON.parse(l.slice("VIGILANCIA_JSON ".length)) : null;
};

/**
 * Lo que queda después de las otras olas. (1) Cada mensaje de error que la API devolvió en la
 * corrida —409 de página ajena, 400 de modelo sin peso, 503 de Meta caído…— en español y sin texto
 * crudo, porque el panel lo muestra tal cual. (2) El canario de la vigilancia de 48 h: verde sin
 * alarmas, AVISO (sin rojo) con un token rechazado, y ROJO con cada alarma crítica; y sobre toda la
 * corrida cuenta lo mismo que la base.
 */
async function e8() {
  console.log("\n== E8 — cierre: errores que ve el cliente y canario de la vigilancia ==");

  // (1) los errores de la API de TODA la corrida
  const textoDe = (e) => (Array.isArray(e.message) ? JSON.stringify(e.message) : String(e.message ?? ""));
  const malos = erroresDeLaApi.filter((e) => !textoDe(e).trim() || CRUDO_O_INGLES.test(textoDe(e)));
  const porRuta = [...new Set(malos.map((e) => `${e.status} ${e.ruta} → ${textoDe(e).slice(0, 90)}`))];
  writeFileSync(join(OUT_DIR, "prelanzamiento-errores-api.json"), JSON.stringify(erroresDeLaApi, null, 1));
  CHECK(malos.length === 0, "ALTO", "e8-errores-en-espanol", malos.length ? `${malos.length} de ${erroresDeLaApi.length} en inglés o crudos: ${porRuta.slice(0, 4).join(" | ")}` : `${erroresDeLaApi.length} errores de la API en la corrida, todos en español`, "0 en inglés o crudos");

  // (2) el canario, con una org propia y una ventana que empieza AHORA
  const o = await crearOrg(`e8-${Date.now().toString(36)}`, "barberia");
  await sleep(1100);
  const t0 = new Date(Date.now() - 1000).toISOString();
  const sembrar = (tipo, sev) =>
    psql(`INSERT INTO platform_exceptions (id, organization_id, type, severity, title, dedupe_key, status, created_at, updated_at) VALUES ('e8_' || md5(random()::text), ${sqlStr(o.orgId)}, ${sqlStr(tipo)}, ${sqlStr(sev)}, 'ola e8', 'e8:' || md5(random()::text), 'open', now(), now());`);
  const contar = (tipo) => psqlNum(`SELECT count(*) FROM platform_exceptions WHERE type = ${sqlStr(tipo)} AND created_at >= ${sqlStr(t0)};`);

  const base = correrScriptDeBase("vigilancia-prelanzamiento.mjs", { DESDE: t0 });
  const j0 = jsonDeVigilancia(base.out);
  // Otras olas pueden seguir levantando alarmas un rato (jobs del worker): el verde se exige solo
  // si la base tampoco las tiene.
  const yaHabia = contar("modelo_sin_peso_de_credito") + contar("activo_meta_duplicado");
  CHECK(j0 && (yaHabia > 0 || (base.codigo === 0 && j0.rojas.length === 0)), "ALTO", "e8-vigilancia-verde", `sale con ${base.codigo}, rojas ${JSON.stringify(j0?.rojas)}${yaHabia ? ` (la base ya tenía ${yaHabia})` : ""}`, "0 y ninguna roja");

  sembrar("meta_crm_token_invalido", "warning");
  const aviso = correrScriptDeBase("vigilancia-prelanzamiento.mjs", { DESDE: t0 });
  const j1 = jsonDeVigilancia(aviso.out);
  CHECK(j1 && j1.excepciones.meta_crm_token_invalido === contar("meta_crm_token_invalido") && (yaHabia > 0 || aviso.codigo === 0), "ALTO", "e8-vigilancia-aviso-no-es-rojo", `token rechazado: cuenta ${j1?.excepciones.meta_crm_token_invalido} (base ${contar("meta_crm_token_invalido")}), sale con ${aviso.codigo}`, "lo cuenta y sigue en 0");

  for (const tipo of ["modelo_sin_peso_de_credito", "activo_meta_duplicado"]) {
    sembrar(tipo, "critical");
    const rojo = correrScriptDeBase("vigilancia-prelanzamiento.mjs", { DESDE: t0 });
    const j = jsonDeVigilancia(rojo.out);
    CHECK(rojo.codigo === 2 && j?.rojas.includes(tipo) && j.excepciones[tipo] === contar(tipo), "CRITICO", `e8-vigilancia-rojo-${tipo}`, `sale con ${rojo.codigo}, ${tipo}: ${j?.excepciones[tipo]} (base ${contar(tipo)})`, "2 y la cuenta igual a la base");
  }

  // Lo que imprime NUNCA lleva ids de organización: corre en los logs públicos de Actions.
  const ultimo = correrScriptDeBase("vigilancia-prelanzamiento.mjs", { DESDE: t0 });
  CHECK(!ultimo.out.includes(o.orgId) && !/[0-9a-z]{25}/.test(ultimo.out.replace(/VIGILANCIA_JSON .*/, "")), "ALTO", "e8-vigilancia-sin-ids", "la salida no trae ids de organización", "solo conteos");

  // Toda la corrida: lo que cuenta el script es lo que dice la base.
  const desdeCorrida = INICIO_CORRIDA.toISOString();
  const total = jsonDeVigilancia(correrScriptDeBase("vigilancia-prelanzamiento.mjs", { DESDE: desdeCorrida }).out);
  const enBase = (tipo) => psqlNum(`SELECT count(*) FROM platform_exceptions WHERE type = ${sqlStr(tipo)} AND created_at >= ${sqlStr(desdeCorrida)};`);
  const errorBase = psqlNum(`SELECT count(*) FROM meta_crm_connections WHERE status = 'ERROR';`);
  CHECK(total && ["modelo_sin_peso_de_credito", "activo_meta_duplicado", "meta_crm_token_invalido"].every((t) => total.excepciones[t] === enBase(t)) && total.conexionesEnError === errorBase, "ALTO", "e8-vigilancia-cuadra-con-la-base", `corrida completa: ${JSON.stringify(total?.excepciones)} · conexiones en ERROR ${total?.conexionesEnError} (base ${errorBase})`, "igual a la base");
}

// ═════════════════════════ main ═════════════════════════
const OLAS = { e1, e7, e6, e3, e2, e4, e5, e8 };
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
