#!/usr/bin/env node
/**
 * PRUEBAS DE CARGA DE LOS AJUSTES DE LANZAMIENTO (dic-2026, L1–L7):
 * una «ola» por etapa con carga (L1 Convi proactivo, L2 atribución, L3 antiabuso del generador, L4
 * tope diario de IA). Mismo estilo que `vigilante.mjs`: `CHECK(cond, severidad, id, detalle, esperado)`.
 *
 *   bash tools/sim/up.sh                  # stack de simulación (mock IA/WhatsApp, Postgres 5433)
 *   node tools/sim/lanzamiento.mjs l3     # una ola
 *   node tools/sim/lanzamiento.mjs all    # todas, encadenadas
 *
 * SOLO contra el stack de simulación: aborta si la API no es local o si la base no es
 * `conversia_sim`. Nunca producción.
 *
 * El informe queda en `tools/sim/out/lanzamiento-resultados.json` (acumula las olas); el proceso
 * sale con 1 si falló un CRITICO o un ALTO.
 */
import { execFile, execFileSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const AQUI = dirname(fileURLToPath(import.meta.url));
const API = process.env.SIM_API ?? "http://127.0.0.1:4000";
const PG_CONTAINER = process.env.SIM_PG_CONTAINER ?? "conversia-sim-postgres";
const PG_DB = process.env.SIM_PG_DB ?? "conversia_sim";
const OUT_DIR = process.env.SIM_OUT ?? join(AQUI, "out");
mkdirSync(OUT_DIR, { recursive: true });

// ───────────────────────── resultados ─────────────────────────
const resultados = []; // { ola, ok, sev, id, detalle, esperado }
const medidas = {};
let olaActual = "-";
const SEV_QUE_FALLA = new Set(["CRITICO", "ALTO"]);
function CHECK(cond, sev, id, detalle, esperado) {
  const ok = !!cond;
  resultados.push({ ola: olaActual, ok, sev, id, detalle: String(detalle), esperado: String(esperado) });
  console.log(`  ${ok ? "PASS" : `[${sev}] FALLA`} · ${id} — ${detalle}${ok ? "" : ` (esperado: ${esperado})`}`);
  return ok;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sqlStr = (s) => `'${String(s).replace(/'/g, "''")}'`;
const sqlIn = (ids) => `(${ids.map(sqlStr).join(",") || "NULL"})`;

// ───────────────────────── base del stack ─────────────────────────
function psql(sql) {
  try {
    return execFileSync("docker", ["exec", "-i", PG_CONTAINER, "psql", "-U", "postgres", "-d", PG_DB, "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  } catch (e) {
    throw new Error(`psql falló: ${sql.slice(0, 120)} → ${String(e.stderr || e.message).slice(0, 300)}`);
  }
}
const psqlNum = (sql) => Number(psql(sql) || 0);
const psqlFilas = (sql) => psql(sql).split("\n").filter(Boolean).map((l) => l.split("|"));

// ───────────────────────── http ─────────────────────────
/** Sin reintentos a propósito: reintentar un POST que quizá llegó contaría un borrador dos veces. */
async function http(method, path, { body, headers = {}, token, origin = ORIGIN } = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { "content-type": "application/json", ...(origin ? { Origin: origin } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const texto = await res.text();
    let data = null;
    try {
      data = JSON.parse(texto);
    } catch {
      data = texto;
    }
    return { status: res.status, data, ms: Date.now() - t0 };
  } catch (e) {
    return { status: 599, data: String(e.cause?.code ?? e.message), ms: Date.now() - t0 };
  }
}

// ───────────────────────── tenants y mensajes del stack (como en vigilante.mjs) ─────────────────────────
const REDIS_CONTAINER = process.env.SIM_REDIS_CONTAINER ?? "conversia-sim-redis";
const WORKER = process.env.SIM_WORKER_CONTAINER ?? "conversia-sim-worker";
const API_CONTAINER = process.env.SIM_API_CONTAINER ?? "conversia-sim-api";
const MOCK_TOKEN = process.env.MOCK_INBOUND_TOKEN ?? "dev-mock-inbound-token";
let ORIGIN = process.env.SIM_ORIGIN_CV ?? null;

/** Borra los contadores de antiabuso (una sola IP da de alta decenas de cuentas en la prueba). */
function limpiarRateLimits() {
  try {
    execFileSync("docker", ["exec", "-i", REDIS_CONTAINER, "sh", "-c", "redis-cli --scan --pattern 'rl:*' | xargs -r redis-cli del >/dev/null"], { encoding: "utf8" });
  } catch {
    /* sin contadores que borrar */
  }
}

function datosDeRegistro(etiqueta, vertical = "barberia") {
  return {
    email: `${etiqueta}@lanzamiento.sim.test`,
    password: `Lanza-${etiqueta.slice(-6)}-A1x!`,
    name: `Dueño ${etiqueta}`,
    organizationName: `LAN ${etiqueta}`,
    country: "CL",
    vertical,
    phone: "+56912345678",
    whatsappConsent: true,
  };
}

/** Qué Origin registra cuentas de marca Conversia en este stack (ver `prelanzamiento.mjs`). */
async function detectarOrigen() {
  if (ORIGIN) return ORIGIN;
  for (const cand of ["https://app.conversia.cl", "http://localhost:3002"]) {
    limpiarRateLimits();
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const r = await http("POST", "/auth/register", { origin: cand, body: datosDeRegistro(`sonda-${stamp}`, "generico") });
    if (r.status < 300 && r.data?.organizationId && psql(`SELECT brand FROM organizations WHERE id=${sqlStr(r.data.organizationId)};`) === "conversia") {
      ORIGIN = cand;
      return cand;
    }
  }
  throw new Error("ningún Origin registra cuentas de marca Conversia en este stack (revisa WEB_URL_CONVERSIA en .env.sim)");
}

/** Org de marca Conversia con su asistente publicado y un canal MOCK. */
async function crearOrg(etiqueta, vertical = "barberia") {
  await detectarOrigen();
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

/** Un mensaje entrante de WhatsApp al canal MOCK de la org. */
async function inbound(slug, phone, text) {
  const wamid = `wamid.lan.${Date.now().toString(36)}.${randomBytes(4).toString("hex")}`;
  const r = await http("POST", "/webhooks/whatsapp", {
    origin: null,
    headers: { "x-conversia-mock-token": MOCK_TOKEN },
    body: {
      object: "whatsapp_business_account",
      entry: [{ id: "0", changes: [{ field: "messages", value: {
        messaging_product: "whatsapp",
        metadata: { display_phone_number: "56900000000", phone_number_id: `mock:${slug}` },
        contacts: [{ profile: { name: `Cliente ${phone.slice(-4)}` }, wa_id: phone }],
        messages: [{ from: phone, id: wamid, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } }],
      } }] }],
    },
  });
  return r.status < 300;
}

/** Espera hasta `ms` a que la conversación de `phone` tenga una respuesta saliente posterior a `desde`. */
async function esperarRespuesta(orgId, phone, desde, ms = 90_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const fila = psql(
      `SELECT m.id, coalesce(m.payload->>'cortesia',''), m.body, c.id, c.ai_enabled FROM messages m JOIN conversations c ON c.id = m.conversation_id JOIN contacts k ON k.id = c.contact_id
        WHERE m.organization_id=${sqlStr(orgId)} AND k.phone LIKE ${sqlStr(`%${phone.slice(-8)}`)} AND m.direction='OUTBOUND' AND m.created_at > ${sqlStr(desde.toISOString())}
        ORDER BY m.created_at DESC LIMIT 1;`,
    );
    if (fila) {
      const [id, cortesia, body, conversationId, aiEnabled] = fila.split("|");
      return { id, cortesia, body, conversationId, aiEnabled: aiEnabled === "t" };
    }
    await sleep(1500);
  }
  return null;
}

async function puertaDeSeguridad() {
  const host = new URL(API).hostname;
  if (!["127.0.0.1", "localhost", "api", "::1"].includes(host)) {
    throw new Error(`SIM_API=${API} no es el stack local. Estas pruebas corren SOLO contra la simulación.`);
  }
  const db = psql("SELECT current_database();");
  if (db !== PG_DB || !/sim/.test(db)) throw new Error(`la base es «${db}», no la de simulación. ABORTO.`);
  const salud = await http("GET", "/health");
  if (salud.status !== 200) throw new Error(`la API del stack no responde (/health → ${salud.status}). ¿Corriste bash tools/sim/up.sh?`);
  console.log(`  stack: API ${API} · base ${db}`);
}

// ═════════════════════════ L3 — antiabuso del generador /crear ═════════════════════════
const ipHash = (ip) => createHash("sha256").update(ip).digest("hex").slice(0, 32);
/** Una IP de prueba única por corrida (los contadores viven una hora: dos corridas no se pisan). */
const RED = `10.${randomBytes(1)[0]}.${randomBytes(1)[0]}`;
let siguienteIp = 1;
const ipNueva = () => `${RED}.${siguienteIp++}`;
const navegador = (n) => `Mozilla/5.0 (Prospecto ${n}; lanzamiento-l3)`;

async function huellaNueva(ip, ua) {
  const r = await http("GET", "/public/crear/huella", { headers: { "x-forwarded-for": ip, "user-agent": ua } });
  return r.status === 200 && typeof r.data?.huella === "string" ? r.data.huella : null;
}
async function borrador(ip, ua, huella, n) {
  return http("POST", "/public/crear/draft", {
    headers: { "x-forwarded-for": ip, "user-agent": ua },
    body: { vertical: "barberia", businessName: `Barbería prospecto ${n}`, ...(huella ? { huella } : {}) },
  });
}
const creado = (r) => r.status === 201 || r.status === 200;

/**
 * El generador con una campaña encima: decenas de personas distintas detrás de UNA IP pública
 * (oficina, universidad) y ninguna bloqueada mientras traiga su huella; sin huella, por IP. Decisión
 * del dueño del 19-dic: con huella, 3 por huella y techo anti-script de 60 por IP; sin huella, 10 por
 * IP y 6 por IP+navegador.
 */
async function l3() {
  console.log("\n== L3 — antiabuso del generador: 50 prospectos desde una misma IP ==");
  const MIN = Number(process.env.L3_MINUTOS ?? 10);
  const sonda = await huellaNueva(ipNueva(), navegador(0));
  if (!sonda) throw new Error("GET /public/crear/huella no responde: la API del stack es de antes de L3 (copia el dist nuevo y reinicia la api).");
  const todos = []; // { ip, ok }
  const anotar = (ip, r) => (todos.push({ ip, status: r.status, ok: creado(r) }), r);

  // Sin huella y con navegadores distintos: los 10 primeros pasan; el 11.º y el 12.º esperan.
  const ipB = ipNueva();
  const b = [];
  for (let i = 0; i < 12; i++) b.push(anotar(ipB, await borrador(ipB, navegador(100 + i), null, `b${i}`)));
  const bOk = b.filter(creado).length;
  const primerTopeB = b.findIndex((r) => r.status === 429);
  CHECK(bOk === 10 && primerTopeB === 10 && b[11].status === 429, "CRITICO", "l3-sin-huella-hasta-10", `${bOk} de 12 creados; el primer 429 en el n.º ${primerTopeB + 1}`, "10 creados; el 11.º y el 12.º esperan (ninguno antes del 10.º)");
  const msgB = String(b[10]?.data?.message ?? "");
  const esperaB = Number(b[10]?.data?.retryAfterSeconds ?? -1);
  CHECK(/^Desde esta conexión/.test(msgB) && /en (\d+ minutos|un minuto|una hora)\./.test(msgB) && esperaB > 0 && esperaB <= 3600, "ALTO", "l3-mensaje-con-espera", `«${msgB}» · retryAfterSeconds ${esperaB}`, "en español, cuánto esperar, sin culpar a la persona; 0 < espera ≤ 3600 s");

  // Sin huella y el MISMO navegador: 6 y el 7.º espera.
  const ipC = ipNueva();
  const c = [];
  for (let i = 0; i < 7; i++) c.push(anotar(ipC, await borrador(ipC, navegador(200), null, `c${i}`)));
  CHECK(c.filter(creado).length === 6 && c[6].status === 429, "ALTO", "l3-sin-huella-mismo-navegador", `${c.filter(creado).length} de 7 creados; el 7.º → ${c[6].status}`, "6 creados, el 7.º espera");

  // La misma huella: 3 y el 4.º espera, con el mensaje «desde este navegador».
  const ipD = ipNueva();
  const hD = await huellaNueva(ipD, navegador(300));
  const d = [];
  for (let i = 0; i < 4; i++) d.push(anotar(ipD, await borrador(ipD, navegador(300), hD, `d${i}`)));
  CHECK(d.filter(creado).length === 3 && d[3].status === 429 && /este navegador/.test(String(d[3].data?.message ?? "")), "ALTO", "l3-misma-huella", `${d.filter(creado).length} de 4 creados; el 4.º → ${d[3].status} «${String(d[3].data?.message ?? "").slice(0, 70)}»`, "3 creados, el 4.º espera «desde este navegador»");

  // Una huella inventada vale como ninguna: cuenta por IP (10).
  const ipF = ipNueva();
  const falsa = `${"x".repeat(16)}.${"y".repeat(22)}`;
  const f = [];
  for (let i = 0; i < 11; i++) f.push(anotar(ipF, await borrador(ipF, navegador(400 + i), falsa, `f${i}`)));
  CHECK(f.filter(creado).length === 10 && f[10].status === 429 && /^Desde esta conexión/.test(String(f[10].data?.message ?? "")), "ALTO", "l3-huella-falsa-cuenta-como-ninguna", `${f.filter(creado).length} de 11 creados; el 11.º → ${f[10].status}`, "10 creados (por IP), el 11.º espera");

  // El techo anti-script: 60 huellas nuevas desde una IP pasan; la 61.ª espera.
  const ipE = ipNueva();
  const e = [];
  for (let i = 0; i < 61; i++) {
    const ua = navegador(500 + i);
    e.push(anotar(ipE, await borrador(ipE, ua, await huellaNueva(ipE, ua), `e${i}`)));
  }
  CHECK(e.slice(0, 60).every(creado) && e[60].status === 429, "ALTO", "l3-techo-anti-script", `${e.filter(creado).length} de 61 creados; el 61.º → ${e[60].status}`, "60 creados, el 61.º espera");

  // La campaña: 50 prospectos distintos, cada uno con su huella, desde UNA IP, repartidos en MIN min.
  const ipA = ipNueva();
  const a = [];
  const paso = (MIN * 60_000) / 50;
  const t0 = Date.now();
  for (let i = 0; i < 50; i++) {
    const ua = navegador(1000 + i);
    a.push(anotar(ipA, await borrador(ipA, ua, await huellaNueva(ipA, ua), `a${i}`)));
    const falta = t0 + (i + 1) * paso - Date.now();
    if (falta > 0 && i < 49) await sleep(falta);
  }
  const aBloq = a.filter((r) => r.status === 429).length;
  CHECK(a.filter(creado).length === 50 && aBloq === 0, "CRITICO", "l3-50-prospectos-una-ip", `${a.filter(creado).length}/50 creados, ${aBloq} bloqueados, en ${((Date.now() - t0) / 60_000).toFixed(1)} min`, "50 creados, 0 bloqueados");

  // Lo que dijo la API cuadra con lo que quedó en la base: un borrador por cada 201, ninguno de más.
  const ips = [...new Set(todos.map((x) => x.ip))];
  const enBase = psqlNum(`SELECT count(*) FROM draft_sessions WHERE ip_hash IN ${sqlIn(ips.map(ipHash))};`);
  const creados = todos.filter((x) => x.ok).length;
  CHECK(enBase === creados, "ALTO", "l3-borradores-en-la-base", `${enBase} en draft_sessions = ${creados} respuestas 201`, "iguales");
  const cincoXX = todos.filter((x) => x.status >= 500);
  CHECK(cincoXX.length === 0, "ALTO", "l3-sin-5xx", `${cincoXX.length} respuestas 5xx de ${todos.length}`, "0");

  medidas.l3 = { red: RED, minutos: MIN, solicitudes: todos.length, creados, bloqueados: todos.filter((x) => x.status === 429).length };
}

// ═════════════════════════ L4 — tope diario de IA: avisar antes de enmudecer ═════════════════════════
const FRASE_ALTA_DEMANDA = "¡Hola! Estamos con alta demanda en este momento; te escribimos en breve. 🙌";

/** Simula consumo de IA del día: una fila `ai_tokens` como las que deja cada turno. */
function consumir(orgId, tokens) {
  psql(`INSERT INTO usage_events (id, organization_id, type, quantity, occurred_at) VALUES ('l4u_' || md5(random()::text), ${sqlStr(orgId)}, 'ai_tokens', ${tokens}, now());`);
}
const contarAvisos = (orgId, tipo) => psqlNum(`SELECT count(DISTINCT date_trunc('second', created_at)) FROM notifications WHERE organization_id=${sqlStr(orgId)} AND type=${sqlStr(tipo)};`);
const contarExc = (orgId, sev) => psqlNum(`SELECT count(*) FROM platform_exceptions WHERE organization_id=${sqlStr(orgId)} AND type='tope_ia_tenant' AND severity=${sqlStr(sev)};`);

/**
 * Un tenant que consume 3,2 millones de tokens en una hora simulada (tope de 3 millones, el de
 * producción): un aviso al 80 %, uno al 100 %, el bot responde «alta demanda, te escribimos en
 * breve» en vez de quedarse mudo, y la conversación queda marcada para el scan de sin-responder.
 */
async function l4() {
  console.log("\n== L4 — tope diario de IA: 3,2 millones de tokens en una hora simulada ==");
  const TOPE = 3_000_000;
  const stamp = Date.now().toString(36);
  const o = await crearOrg(`l4-${stamp}`);
  psql(`UPDATE organizations SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{limits}', coalesce(settings->'limits', '{}'::jsonb) || '{"aiTokensDaily": ${TOPE}}'::jsonb) WHERE id=${sqlStr(o.orgId)};`);
  const tel = (n) => `5697${stamp.slice(-4).replace(/\D/g, "7").padStart(4, "7")}${String(n).padStart(3, "0")}`;

  // Al 82 %: el bot responde normal, y sale UN aviso aunque lleguen tres mensajes.
  consumir(o.orgId, 2_460_000);
  const antes = new Date(Date.now() - 1000);
  for (let i = 1; i <= 3; i++) await inbound(o.slug, tel(i), `Hola, ¿tienen hora para mañana? (${i})`);
  const normales = [];
  for (let i = 1; i <= 3; i++) normales.push(await esperarRespuesta(o.orgId, tel(i), antes));
  CHECK(normales.every((r) => r && !r.cortesia && r.body !== FRASE_ALTA_DEMANDA), "CRITICO", "l4-al-80-responde-normal", `${normales.filter((r) => r && !r.cortesia).length}/3 respuestas normales del bot`, "3 respuestas del bot, ninguna de cortesía");
  await sleep(4000); // la cola de notificaciones escribe las filas in-app
  const aviso80 = contarAvisos(o.orgId, "ai.budget_warning");
  CHECK(aviso80 === 1 && contarExc(o.orgId, "warning") === 1, "CRITICO", "l4-un-aviso-al-80", `${aviso80} aviso(s) ai.budget_warning · ${contarExc(o.orgId, "warning")} excepción(es) tope_ia_tenant en aviso`, "1 y 1 (tres turnos sobre el 80 %, un solo aviso)");

  // Al 107 %: tres clientes nuevos y uno que ya escribía. Cada uno recibe la frase; nadie queda mudo.
  consumir(o.orgId, 740_000);
  const despues = new Date(Date.now() - 1000);
  const quienes = [4, 5, 6, 1];
  for (const n of quienes) await inbound(o.slug, tel(n), `Hola, quiero agendar (${n})`);
  const cortadas = [];
  for (const n of quienes) cortadas.push(await esperarRespuesta(o.orgId, tel(n), despues));
  const conFrase = cortadas.filter((r) => r && r.cortesia === "tope_ia" && r.body === FRASE_ALTA_DEMANDA);
  CHECK(conFrase.length === quienes.length, "CRITICO", "l4-al-100-cortesia-no-silencio", `${conFrase.length}/${quienes.length} clientes recibieron «${FRASE_ALTA_DEMANDA}» · ${cortadas.filter((r) => !r).length} sin ninguna respuesta`, "todos con la frase de cortesía, ninguno mudo");
  const marcadas = psqlNum(`SELECT count(*) FROM conversations WHERE id IN ${sqlIn(cortadas.filter(Boolean).map((r) => r.conversationId))} AND ai_enabled = false AND meta->'esperaHumana'->>'motivo' = 'tope_ia';`);
  CHECK(marcadas === quienes.length, "ALTO", "l4-conversaciones-marcadas", `${marcadas}/${quienes.length} con la IA en pausa y marcadas «esperaHumana: tope_ia»`, "todas");

  // Más mensajes sobre el tope: el aviso del 100 % sigue siendo uno.
  for (let n = 7; n <= 9; n++) await inbound(o.slug, tel(n), `Hola (${n})`);
  for (let n = 7; n <= 9; n++) await esperarRespuesta(o.orgId, tel(n), despues);
  await sleep(4000);
  const aviso100 = contarAvisos(o.orgId, "ai.budget_reached");
  CHECK(aviso100 === 1 && contarExc(o.orgId, "critical") === 1 && contarAvisos(o.orgId, "ai.budget_warning") === 1, "CRITICO", "l4-un-aviso-al-100", `${aviso100} aviso(s) ai.budget_reached · ${contarExc(o.orgId, "critical")} excepción(es) crítica(s) · avisos del 80 % ${contarAvisos(o.orgId, "ai.budget_warning")}`, "1, 1 y sigue 1 (siete turnos sobre el 100 %)");

  // El scan de sin-responder ve la conversación cortada: se la pone 4 min atrás y se corre el scan.
  const conv = cortadas[0]?.conversationId;
  psql(`UPDATE conversations SET last_message_at = now() - interval '4 minutes' WHERE id=${sqlStr(conv)};`);
  const salida = execFileSync("docker", ["exec", WORKER, "node", "-e", "import('/app/apps/worker/dist/reliability-monitor.js').then(m=>m.scanUnanswered()).then(n=>{console.log('ALERTAS:'+n);process.exit(0)}).catch(e=>{console.error(e);process.exit(1)})"], { encoding: "utf8" });
  await sleep(4000);
  const alertada = psqlNum(`SELECT count(*) FROM notifications WHERE organization_id=${sqlStr(o.orgId)} AND type='conversation.unanswered' AND (meta->>'conversationId')=${sqlStr(conv)};`);
  CHECK(alertada >= 1, "CRITICO", "l4-scan-sin-responder-la-ve", `${alertada} alerta(s) conversation.unanswered para la conversación cortada (${salida.trim().split("\n").pop()})`, "≥ 1: la frase de cortesía no cuenta como respuesta");

  // Y en cuanto responde una persona, el scan la suelta.
  psql(`INSERT INTO messages (id, organization_id, conversation_id, direction, author_type, body, status, created_at) VALUES ('l4h_' || md5(random()::text), ${sqlStr(o.orgId)}, ${sqlStr(conv)}, 'OUTBOUND', 'USER', 'Hola, te ayudo yo', 'SENT', now());`);
  psql(`UPDATE conversations SET last_message_at = now() - interval '4 minutes' WHERE id=${sqlStr(conv)};`);
  const antesDelSegundo = alertada;
  execFileSync("docker", ["exec", WORKER, "node", "-e", "import('/app/apps/worker/dist/reliability-monitor.js').then(m=>m.scanUnanswered()).then(()=>process.exit(0))"], { encoding: "utf8" });
  await sleep(4000);
  const despuesDelHumano = psqlNum(`SELECT count(*) FROM notifications WHERE organization_id=${sqlStr(o.orgId)} AND type='conversation.unanswered' AND (meta->>'conversationId')=${sqlStr(conv)};`);
  CHECK(despuesDelHumano === antesDelSegundo, "ALTO", "l4-responde-una-persona-y-se-calla", `alertas antes ${antesDelSegundo}, después ${despuesDelHumano}`, "sin alertas nuevas");

  medidas.l4 = { org: o.slug, tope: TOPE, consumido: 3_200_000, aviso80, aviso100, cortadas: conFrase.length };
}

// ═════════════════════════ L2 — atribución: ref corto y Purchase por CAPI ═════════════════════════
const MOCK_GRAPH = process.env.SIM_MOCK_GRAPH_CONTAINER ?? "conversia-sim-mock-graph";
const ALFABETO_REF = "23456789abcdefghjkmnpqrstuvwxyz";
const refNuevo = () => Array.from(randomBytes(8), (b) => ALFABETO_REF[b % ALFABETO_REF.length]).join("");
/** Token del Flow de juguete: lleva el pago dentro (ver tools/sim/mock-flow.mjs). */
const tokenMockFlow = (pago) => `simtok.${Buffer.from(JSON.stringify(pago), "utf8").toString("base64url")}`;

/** Cifra como `encryptSecret` de la API (AES-256-GCM con CREDENTIALS_ENCRYPTION_KEY de .env.sim). */
function cifrar(plano) {
  const env = readFileSync(join(AQUI, ".env.sim"), "utf8");
  const clave = /^CREDENTIALS_ENCRYPTION_KEY=(.*)$/m.exec(env)?.[1]?.trim();
  if (!clave) throw new Error("no encontré CREDENTIALS_ENCRYPTION_KEY en tools/sim/.env.sim");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(clave, "hex"), iv);
  const enc = Buffer.concat([c.update(plano, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}

/**
 * Habla con el Graph de juguete desde adentro de su contenedor (el puerto no se publica).
 * Sale DESDE el callback del write: `write(t); process.exit()` corta la tubería a los 64 KB y los 200
 * Purchase guardados no caben (la ola abortaba con «Unterminated string in JSON at position 65536»).
 */
function mockGraph(ruta, metodo = "GET", cuerpo = null) {
  const js = `fetch('http://localhost:4022${ruta}',{method:'${metodo}',headers:{'content-type':'application/json'},body:${cuerpo ? JSON.stringify(JSON.stringify(cuerpo)) : "undefined"}}).then(r=>r.text()).then(t=>{process.stdout.write(t,()=>process.exit(0))}).catch(e=>{console.error(e.message);process.exit(1)})`;
  return JSON.parse(execFileSync("docker", ["exec", MOCK_GRAPH, "node", "-e", js], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) || "null");
}

const PASADA_CAPI_JS = "import('/app/apps/worker/dist/capi-funnel.js').then(m=>m.reintentarCapiPendientes()).then(r=>{console.log('COLA:'+JSON.stringify(r));process.exit(0)}).catch(e=>{console.error(e);process.exit(1)})";
const leerPasada = (out) => JSON.parse(String(out).split("\n").find((l) => l.startsWith("COLA:"))?.slice(5) ?? "null");
const sumarPasadas = (ps) => ps.reduce((a, p) => ({ enviados: a.enviados + (p?.enviados ?? 0), siguenPendientes: p?.siguenPendientes ?? a.siguenPendientes, vencidos: a.vencidos + (p?.vencidos ?? 0), descartados: a.descartados + (p?.descartados ?? 0), pasadas: a.pasadas + 1 }), { enviados: 0, siguenPendientes: 0, vencidos: 0, descartados: 0, pasadas: 0 });

/**
 * Pasadas de la cola CAPI dentro del worker, una tras otra como las del intervalo de producción (cada
 * 10 min, de a 100), hasta que una no mande nada. `paralelas` corre varias A LA VEZ en cada vuelta: es
 * lo que pasa con dos réplicas del worker, y ninguna fila puede salir dos veces.
 */
async function vaciarColaCapi({ paralelas = 1, maxVueltas = 8 } = {}) {
  const todas = [];
  for (let v = 0; v < maxVueltas; v++) {
    const vuelta = await Promise.all(
      Array.from({ length: paralelas }, () =>
        new Promise((ok, mal) => execFile("docker", ["exec", WORKER, "node", "-e", PASADA_CAPI_JS], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }, (e, out) => (e ? mal(e) : ok(leerPasada(out))))),
      ),
    );
    todas.push(...vuelta);
    if (vuelta.every((p) => !p?.enviados)) break;
  }
  return sumarPasadas(todas);
}

/** Espera a que la condición se cumpla (la cola de eventos y la de CAPI son asíncronas). */
async function hasta(fn, ms = 60_000, paso = 1500) {
  const t0 = Date.now();
  let v = fn();
  while (!v && Date.now() - t0 < ms) {
    await sleep(paso);
    v = fn();
  }
  return v;
}

/**
 * 200 pagos simulados con y sin `ref` → 200 Purchase en el Meta de juguete, 0 duplicados, y la
 * atribución correcta en el 100 % de los que traían `ref`. Las fases:
 *   1. SIN credenciales de la marca: los 200 quedan en la cola pendiente (no se pierden, no fallan el
 *      pago) y Meta no recibe nada; las 100 conversaciones de origen quedan «pagado».
 *   2. Se cargan las credenciales de Conversia y la cola se vacía: 200 Purchase, uno por pago.
 *   3. El webhook repetido (Flow reintenta) no manda nada nuevo ni vuelve a etiquetar.
 *   4. Meta caído: los pagos esperan en la cola y salen cuando vuelve.
 *   5. Registrarse con la compra deja el origen y el pago en `organizations.acquisition`.
 * Necesita la api Y el worker con FUNNEL_CAPI_ENABLED=true (el cortafuegos de entorno): la api decide si
 * encola y el worker si manda; sin él en la api no se encola NADA (ni a la cola pendiente), y la ola lo
 * dice antes de empezar.
 */
async function l2() {
  console.log("\n== L2 — atribución: 200 pagos con y sin ref → Purchase por CAPI ==");
  const N = Number(process.env.L2_PAGOS ?? 200);
  for (const c of [API_CONTAINER, WORKER]) {
    if (execFileSync("docker", ["exec", c, "sh", "-c", "echo ${FUNNEL_CAPI_ENABLED:-}"], { encoding: "utf8" }).trim() !== "true") {
      throw new Error(`${c} no tiene FUNNEL_CAPI_ENABLED=true: recréalo con esa variable (ver tools/sim/README.md, «Lanzamiento») y vuelve a copiar su dist.`);
    }
  }
  // El vendedor del stack: org `tubot` con su agente `conversia-ventas` (VIGILANTE_VENDEDOR por defecto).
  const vendedor = psql(`SELECT o.id FROM organizations o JOIN agents a ON a.organization_id = o.id WHERE o.slug = 'tubot' AND a.slug = 'conversia-ventas' AND a.deleted_at IS NULL LIMIT 1;`);
  if (!vendedor) throw new Error("el stack no tiene la org `tubot` con el agente `conversia-ventas` (la crea la ola v3 de vigilante.mjs)");
  // El plan de entrada de Créditos IA, el único tipo que vende `/precios` (si el stack no lo trae).
  psql(`INSERT INTO plans (id, code, name, price_clp, brand, active, is_public, period_days) VALUES ('plan_l2_creditos_base', 'conversia_creditos_base', 'Mensual', 24990, 'conversia', true, true, 30) ON CONFLICT (code) DO UPDATE SET active = true, is_public = true;`);
  const precio = psqlNum(`SELECT price_clp FROM plans WHERE code = 'conversia_creditos_base';`);
  // La pasarela de juguete y la medición SIN credenciales (fase 1).
  psql(
    `INSERT INTO platform_settings (key, value, updated_at) VALUES ('flow.apiKey', '${cifrar("sim-flow-api-key")}', now()), ('flow.secretKey', '${cifrar("sim-flow-secret-key")}', now()), ('flow.baseUrl', 'http://mock-flow:4021/api', now()) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();` +
      ` DELETE FROM platform_settings WHERE key LIKE 'marketing:meta%' AND key <> 'marketing:meta:ultimo';`,
  );
  mockGraph("/__reiniciar", "POST");
  // Lo que dejó en la cola una corrida anterior (abortada) se adelantaría a las filas de esta: las
  // pasadas toman primero las más viejas.
  psql(`UPDATE capi_outbox SET status = 'expired', last_error = 'sim: resto de una corrida anterior' WHERE status IN ('pending', 'sending');`);

  // 100 conversaciones del bot vendedor con su ref (lo que deja el worker al mandar un enlace).
  const stamp = Date.now().toString(36);
  const conRef = [];
  const sql = [];
  for (let i = 0; i < N / 2; i++) {
    const conv = `l2v_${stamp}_${i}`;
    const contacto = `l2c_${stamp}_${i}`;
    const ref = refNuevo();
    conRef.push({ ref, conv, campana: `camp-l2-${i % 4}` });
    sql.push(
      `INSERT INTO contacts (id, organization_id, phone, campaign_id, updated_at) VALUES (${sqlStr(contacto)}, ${sqlStr(vendedor)}, ${sqlStr(`5695${String(i).padStart(7, "0")}`)}, ${sqlStr(`camp-l2-${i % 4}`)}, now());`,
      `INSERT INTO conversations (id, organization_id, contact_id, updated_at) VALUES (${sqlStr(conv)}, ${sqlStr(vendedor)}, ${sqlStr(contacto)}, now());`,
      `INSERT INTO attribution_refs (ref, organization_id, conversation_id, contact_id, campaign_id) VALUES (${sqlStr(ref)}, ${sqlStr(vendedor)}, ${sqlStr(conv)}, ${sqlStr(contacto)}, ${sqlStr(`camp-l2-${i % 4}`)});`,
    );
  }
  for (let i = 0; i < sql.length; i += 60) psql(`BEGIN;\n${sql.slice(i, i + 60).join("\n")}\nCOMMIT;`);

  // Los pagos: checkout público (una IP por compra: el antiabuso deja 5 por IP) y el webhook de Flow.
  const compras = [];
  const pagar = async (i, ref) => {
    const r = await http("POST", "/public/checkout", {
      headers: { "x-forwarded-for": `10.${200 + (i % 50)}.${Math.floor(i / 50)}.${i % 250}` },
      body: { planCode: "conversia_creditos_base", email: `l2-${stamp}-${i}@cliente.sim.test`, phone: "+56911112222", ...(ref ? { ref } : {}) },
    });
    if (r.status >= 300 || !r.data?.token) throw new Error(`checkout ${i}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
    const orden = psql(`SELECT commerce_order FROM pending_purchases WHERE token = ${sqlStr(r.data.token)};`);
    const flow = tokenMockFlow({ commerceOrder: orden, amount: precio, status: 2 });
    const w = await http("POST", "/billing/webhooks/flow", { body: { token: flow } });
    const c = { i, ref, orden, compra: r.data.token, flow, webhook: w.status };
    compras.push(c);
    return c;
  };
  for (let i = 0; i < N; i++) await pagar(i, i % 2 === 0 ? conRef[i / 2].ref : null);
  const pagadas = psqlNum(`SELECT count(*) FROM pending_purchases WHERE commerce_order IN ${sqlIn(compras.map((c) => c.orden))} AND status = 'PAID';`);
  CHECK(pagadas === N && compras.every((c) => c.webhook < 300), "CRITICO", "l2-pagos-confirmados", `${pagadas}/${N} compras pagadas por el webhook de Flow`, `${N}, ningún webhook rechazado`);

  // Fase 1 — sin credenciales: todo en la cola, nada a Meta.
  const llaves = compras.map((c) => `compra_sin_cuenta:${c.orden}`);
  const enCola = await hasta(() => psqlNum(`SELECT count(*) FROM capi_outbox WHERE event_key IN ${sqlIn(llaves)} AND status = 'pending';`) === N && N);
  const aMeta1 = mockGraph("/__capi").length;
  CHECK(enCola === N && aMeta1 === 0, "CRITICO", "l2-sin-credenciales-espera-en-la-cola", `${psqlNum(`SELECT count(*) FROM capi_outbox WHERE event_key IN ${sqlIn(llaves)} AND status = 'pending';`)} pendientes · ${aMeta1} eventos en Meta`, `${N} pendientes y 0 en Meta (el pago no falla)`);

  // La atribución: las 100 conversaciones con ref quedan «pagado», y ninguna otra.
  const etiquetadas = () =>
    psqlFilas(
      `SELECT ta.entity_id FROM tag_assignments ta JOIN tags t ON t.id = ta.tag_id WHERE ta.organization_id = ${sqlStr(vendedor)} AND t.name = 'pagado' AND ta.entity_type = 'conversation' AND ta.entity_id LIKE ${sqlStr(`l2v_${stamp}_%`)};`,
    ).map((f) => f[0]);
  const marcadas = new Set(await hasta(() => (etiquetadas().length >= N / 2 ? etiquetadas() : null), 30_000) ?? etiquetadas());
  const bien = conRef.filter((x) => marcadas.has(x.conv)).length;
  CHECK(bien === N / 2 && marcadas.size === N / 2, "CRITICO", "l2-atribucion-100", `${bien}/${N / 2} conversaciones con ref quedaron «pagado» · ${marcadas.size} etiquetadas en total`, "100 % de las que traían ref, ninguna de más");
  // El disparador del flujo «pagado» del tenant vendedor: un `tag.added` por conversación (el worker
  // lo registra en integration_events y lo convierte en `tag_added` para sus flujos).
  const eventosDelFlujo = () => psqlNum(`SELECT count(*) FROM integration_events WHERE organization_id = ${sqlStr(vendedor)} AND provider = 'events' AND type = 'tag.added' AND (payload->>'tag') = 'pagado' AND (payload->>'ref') IN ${sqlIn(conRef.map((x) => x.ref))};`);
  const flujo = await hasta(() => (eventosDelFlujo() >= N / 2 ? eventosDelFlujo() : 0), 30_000) || eventosDelFlujo();
  CHECK(flujo === N / 2, "ALTO", "l2-dispara-el-flujo-pagado", `${flujo} eventos tag.added «pagado» en el tenant vendedor`, `${N / 2}, uno por conversación`);

  // Fase 2 — se cargan las credenciales de Conversia y la cola sale.
  psql(`INSERT INTO platform_settings (key, value, updated_at) VALUES ('marketing:meta:conversia', ${sqlStr(JSON.stringify({ datasetId: DATASET_L2, tokenCipher: cifrar("sim-capi-token"), enabled: true, pixelId: "PX-SIM" }))}, now()) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now();`);
  // Dos pasadas A LA VEZ en cada vuelta (dos réplicas del worker): la fila se TOMA antes de mandarla.
  const pasada = await vaciarColaCapi({ paralelas: 2 });
  const recibidos = mockGraph("/__capi").filter((e) => e.dataset === DATASET_L2);
  const purchases = recibidos.filter((e) => e.event_name === "Purchase");
  const ids = new Set(purchases.map((e) => e.event_id));
  const valorOk = purchases.every((e) => e.custom_data?.currency === "CLP" && e.custom_data?.value === Math.round(precio / 1.19));
  CHECK(purchases.length === N && ids.size === N && valorOk, "CRITICO", "l2-200-purchase-0-duplicados", `${purchases.length} Purchase (${ids.size} event_id distintos) · pasada ${JSON.stringify(pasada)} · valor ${purchases[0]?.custom_data?.value} CLP sin IVA`, `${N} Purchase, ${N} distintos, en CLP sin IVA`);
  const conIdDelPago = purchases.filter((e) => compras.some((c) => String(e.event_id).includes(c.orden))).length;
  CHECK(conIdDelPago === N, "ALTO", "l2-event-id-es-el-pago", `${conIdDelPago}/${N} Purchase con el commerceOrder del pago en su event_id`, "todos (Meta deduplica por ahí)");
  CHECK(psqlNum(`SELECT count(*) FROM capi_outbox WHERE event_key IN ${sqlIn(llaves)} AND status = 'sent';`) === N, "ALTO", "l2-cola-vacia", `${psqlNum(`SELECT count(*) FROM capi_outbox WHERE event_key IN ${sqlIn(llaves)} AND status = 'sent';`)} de ${N} en «sent»`, `${N}`);

  // Fase 3 — Flow reintenta el webhook de 20 pagos: nada nuevo a Meta, nada nuevo etiquetado.
  for (const c of compras.slice(0, 20)) await http("POST", "/billing/webhooks/flow", { body: { token: c.flow } });
  await sleep(4000);
  await vaciarColaCapi();
  const despuesDelReintento = mockGraph("/__capi").filter((e) => e.dataset === DATASET_L2 && e.event_name === "Purchase").length;
  CHECK(despuesDelReintento === N && etiquetadas().length === N / 2, "CRITICO", "l2-webhook-repetido-no-duplica", `${despuesDelReintento} Purchase · ${etiquetadas().length} conversaciones «pagado»`, `${N} y ${N / 2}: sin duplicados`);

  // Fase 4 — Meta caído: 10 pagos más esperan en la cola y salen cuando vuelve.
  mockGraph("/__config", "POST", { capiFalla: true });
  const extra = [];
  for (let i = N; i < N + 10; i++) extra.push(await pagar(i, null));
  const llavesExtra = extra.map((c) => `compra_sin_cuenta:${c.orden}`);
  const esperando = await hasta(() => psqlNum(`SELECT count(*) FROM capi_outbox WHERE event_key IN ${sqlIn(llavesExtra)} AND status = 'pending' AND last_error = 'meta_503';`) === 10 && 10);
  mockGraph("/__config", "POST", { capiFalla: false });
  await vaciarColaCapi();
  const finales = mockGraph("/__capi").filter((e) => e.dataset === DATASET_L2 && e.event_name === "Purchase");
  CHECK(esperando === 10 && finales.length === N + 10 && new Set(finales.map((e) => e.event_id)).size === N + 10, "ALTO", "l2-meta-caido-espera-y-sale", `${esperando}/10 esperaron con meta_503 · ${finales.length} Purchase en total, ${new Set(finales.map((e) => e.event_id)).size} distintos`, `10 · ${N + 10} · ${N + 10}`);

  // Fase 5 — registrarse con la compra: la cuenta lleva su origen y su pago.
  const muestra = compras.filter((c) => c.ref).slice(0, 10);
  await detectarOrigen();
  let conOrigen = 0;
  for (const c of muestra) {
    limpiarRateLimits();
    const r = await http("POST", "/auth/register", { body: { ...datosDeRegistro(`l2r-${stamp}-${c.i}`), email: `l2-${stamp}-${c.i}@cliente.sim.test`, purchaseToken: c.compra } });
    if (r.status >= 300 || !r.data?.organizationId) continue;
    const a = JSON.parse(psql(`SELECT coalesce(acquisition::text, 'null') FROM organizations WHERE id = ${sqlStr(r.data.organizationId)};`) || "null");
    const esperado = conRef.find((x) => x.ref === c.ref);
    if (a?.ref === c.ref && a?.conversationId === esperado.conv && a?.campaignId === esperado.campana && a?.pago?.referencia === c.orden && a?.fuente === "bot_vendedor") conOrigen++;
  }
  CHECK(conOrigen === muestra.length, "ALTO", "l2-acquisition-al-registrarse", `${conOrigen}/${muestra.length} cuentas con ref, conversación, campaña y pago en organizations.acquisition`, "todas");

  medidas.l2 = { pagos: N, etiquetadas: marcadas.size, purchases: purchases.length, eventosTagAdded: flujo, metaCaido: esperando };
  psql(`DELETE FROM platform_settings WHERE key IN ('flow.apiKey','flow.secretKey','flow.baseUrl','marketing:meta:conversia');`);
}
const DATASET_L2 = "DS-L2-SIM";

// ═════════════════════════ ejecución ═════════════════════════
// ───────────────────────── L1 — Convi toma la iniciativa ─────────────────────────

/**
 * L1 — 45 tenants en 9 estados de montaje durante 48 h SIMULADAS (domingo 12:00 → martes 12:00, hora de
 * Chile), con el reloj de la pasada inyectado (`convi-proactivo-cli.js --ahora … --hasta …`, una pasada
 * cada 15 min). El quinto de cada grupo vive en Bogotá (UTC-5): su silencio de 22 a 08 cae a otra hora.
 * Entre los dos tramos, el dueño actúa por la API: aplica la lectura de sus conversaciones, pospone una
 * corrección y descarta otra.
 *
 * Cada tenant tiene que recibir EXACTAMENTE las propuestas que su estado dicta, ninguna de noche (en SU
 * hora), ninguna duplicada, nunca más de 2 abiertas en ningún momento, y aplicar una deja el asistente en
 * BORRADOR con el paso siguiente (publicar) listo. Necesita el worker con `CONVI_PROACTIVO=off` (el
 * intervalo propio del worker usaría el reloj real; ver tools/sim/docker-compose.lanzamiento.yml): la ola
 * lo enciende solo para su CLI.
 */
async function l1() {
  console.log("\n== L1 — Convi proactivo: 45 tenants, 48 h simuladas ==");
  if (!psqlNum(`SELECT count(*) FROM information_schema.tables WHERE table_name = 'convi_nudges';`)) {
    throw new Error("falta la tabla convi_nudges: aplica la migración 20261221090000_convi_proactivo y sql/setup.sql en el stack");
  }
  try {
    execFileSync("docker", ["exec", WORKER, "test", "-f", "/app/apps/worker/dist/convi-proactivo-cli.js"]);
  } catch {
    throw new Error("el worker del stack no tiene convi-proactivo-cli.js: copia su dist");
  }
  if (execFileSync("docker", ["exec", WORKER, "sh", "-c", "echo ${CONVI_PROACTIVO:-}"], { encoding: "utf8" }).trim() !== "off") {
    throw new Error("el worker del stack tiene encendido Convi proactivo con el reloj real: recréalo con docker-compose.lanzamiento.yml (CONVI_PROACTIVO=off) y vuelve a copiar su dist");
  }
  await detectarOrigen();

  const H = 3_600_000;
  const T0 = new Date(process.env.L1_T0 ?? "2026-12-20T15:00:00Z"); // domingo 12:00 en Santiago
  const t = (horas) => new Date(T0.getTime() + horas * H).toISOString();
  // `todo_junto`: tres avisos a la vez (cliente esperando, tope de IA y créditos) → salen las DOS de más
  // prioridad y la tercera no: es el caso que pone a prueba el tope de 2 abiertas.
  const GRUPOS = ["sin_canal", "sin_publicar", "sin_prueba", "lectura", "respuesta", "sin_responder", "creditos", "tope", "todo_junto"];
  const stamp = Date.now().toString(36);
  const nid = (p) => `${p}l1${randomBytes(8).toString("hex")}`;

  // 1) Los tenants, por la API (dueño, roles y asistente como los de verdad).
  const tenants = [];
  for (const grupo of GRUPOS) {
    for (let i = 1; i <= 5; i++) {
      limpiarRateLimits();
      const et = `l1-${grupo.replace(/_/g, "")}-${i}-${stamp}`;
      const r = await http("POST", "/auth/register", { body: datosDeRegistro(et) });
      if (r.status >= 300 || !r.data?.organizationId) throw new Error(`registro ${et}: HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 160)}`);
      const orgId = r.data.organizationId;
      tenants.push({
        grupo,
        i,
        orgId,
        token: r.data.token,
        agentId: psql(`SELECT id FROM agents WHERE organization_id=${sqlStr(orgId)} AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1;`),
        ownerId: psql(`SELECT user_id FROM organization_users WHERE organization_id=${sqlStr(orgId)} ORDER BY created_at ASC LIMIT 1;`),
        tz: i === 5 ? "America/Bogota" : "America/Santiago",
      });
    }
  }
  const ids = tenants.map((x) => x.orgId);

  // 2) Su estado, con fechas relativas al reloj simulado.
  const sql = [];
  const msg = (orgId, conv, direction, body, at, agentId) =>
    `INSERT INTO messages (id, organization_id, conversation_id, direction, author_type, body, status, created_at${agentId ? ", agent_id" : ""}) VALUES (${sqlStr(nid("ms"))}, ${sqlStr(orgId)}, ${sqlStr(conv)}, '${direction}', '${direction === "INBOUND" ? "CONTACT" : "AGENT"}', ${sqlStr(body)}, '${direction === "INBOUND" ? "DELIVERED" : "SENT"}', ${sqlStr(at)}${agentId ? `, ${sqlStr(agentId)}` : ""});`;
  const conversacion = (x, nombre, apellido, mensajes, { ia = true } = {}) => {
    const c = nid("cv");
    const k = nid("ct");
    const ultimo = mensajes[mensajes.length - 1][2];
    sql.push(`INSERT INTO contacts (id, organization_id, first_name, last_name, phone, created_at, updated_at) VALUES (${sqlStr(k)}, ${sqlStr(x.orgId)}, ${sqlStr(nombre)}, ${sqlStr(apellido)}, ${sqlStr(`+5699${randomBytes(3).readUIntBE(0, 3) % 10_000_000}`)}, ${sqlStr(t(-48))}, now());`);
    sql.push(`INSERT INTO conversations (id, organization_id, contact_id, channel_connection_id, ai_enabled, active_agent_id, last_message_at, created_at, updated_at) VALUES (${sqlStr(c)}, ${sqlStr(x.orgId)}, ${sqlStr(k)}, ${sqlStr(x.canalId)}, ${ia}, ${sqlStr(x.agentId)}, ${sqlStr(ultimo)}, ${sqlStr(mensajes[0][2])}, now());`);
    for (const [dir, body, at] of mensajes) sql.push(msg(x.orgId, c, dir, body, at, dir === "OUTBOUND" ? x.agentId : null));
    return c;
  };
  const aviso = (x, type, title, at, meta = {}) =>
    sql.push(`INSERT INTO notifications (id, organization_id, user_id, type, title, meta, created_at) VALUES (${sqlStr(nid("nt"))}, ${sqlStr(x.orgId)}, ${sqlStr(x.ownerId)}, ${sqlStr(type)}, ${sqlStr(title)}, ${sqlStr(JSON.stringify(meta))}::jsonb, ${sqlStr(at)});`);
  const juicio = (x, conv, texto, at, score, sugerencia) => {
    const m = nid("ms");
    sql.push(`INSERT INTO messages (id, organization_id, conversation_id, direction, author_type, body, status, created_at, agent_id) VALUES (${sqlStr(m)}, ${sqlStr(x.orgId)}, ${sqlStr(conv)}, 'OUTBOUND', 'AGENT', ${sqlStr(texto)}, 'SENT', ${sqlStr(at)}, ${sqlStr(x.agentId)});`);
    sql.push(`INSERT INTO bot_quality_reviews (id, organization_id, conversation_id, message_id, agent_id, score, flags, motivo, sugerencia, judge_model, created_at) VALUES (${sqlStr(nid("bq"))}, ${sqlStr(x.orgId)}, ${sqlStr(conv)}, ${sqlStr(m)}, ${sqlStr(x.agentId)}, ${score}, ARRAY['precio_inventado'], 'Dio un precio que no está en la lista de servicios.', ${sqlStr(sugerencia)}, 'sim', ${sqlStr(at)});`);
  };
  const charlaNormal = (x) => conversacion(x, "Pedro", "Soto", [["INBOUND", "¿Atienden el sábado?", t(-24)], ["OUTBOUND", "Sí, el sábado atendemos de 10 a 14.", t(-23.9)]]);

  for (const x of tenants) {
    sql.push(`UPDATE organizations SET timezone=${sqlStr(x.tz)}, settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{validUntil}', '"2027-12-31T00:00:00.000Z"'::jsonb) WHERE id=${sqlStr(x.orgId)};`);
    sql.push(`DELETE FROM conversation_credit_lots WHERE organization_id=${sqlStr(x.orgId)};`);
    sql.push(`UPDATE agents SET created_at=${sqlStr(t(x.grupo === "sin_canal" ? -1 : x.grupo === "sin_publicar" ? -48 : -72))} WHERE organization_id=${sqlStr(x.orgId)};`);
    if (x.grupo === "sin_canal") continue;
    x.canalId = nid("ch");
    sql.push(`INSERT INTO channel_connections (id, organization_id, type, name, status, default_agent_id, created_at, updated_at) VALUES (${sqlStr(x.canalId)}, ${sqlStr(x.orgId)}, 'WHATSAPP_CLOUD', 'WhatsApp L1', 'active', ${sqlStr(x.agentId)}, ${sqlStr(t(x.grupo === "sin_publicar" ? -20 : -30))}, now());`);
    if (x.grupo === "sin_publicar") continue;
    sql.push(`UPDATE agent_versions SET status='PUBLISHED', published_at=${sqlStr(t(-26))} WHERE id=(SELECT id FROM agent_versions WHERE agent_id=${sqlStr(x.agentId)} ORDER BY version ASC LIMIT 1);`);
    sql.push(`UPDATE agents SET active=true, current_version_id=(SELECT id FROM agent_versions WHERE agent_id=${sqlStr(x.agentId)} AND status='PUBLISHED' LIMIT 1) WHERE id=${sqlStr(x.agentId)};`);
    if (x.grupo === "lectura") {
      conversacion(x, "Ana", "Rojas", [["INBOUND", "¿Tienen estacionamiento?", t(-30)], ["OUTBOUND", "No tengo esa información, lo consulto con el equipo.", t(-29.9)]]);
      conversacion(x, "Luis", "Mena", [["INBOUND", "hola, hay estacionamiento cerca?", t(-28)], ["OUTBOUND", "No sé, te comunico con alguien del equipo.", t(-27.9)]]);
      conversacion(x, "Rosa", "Vidal", [["INBOUND", "¿El estacionamiento es gratis?", t(-26)], ["OUTBOUND", "No cuento con ese dato, lo consulto.", t(-25.9)]]);
    }
    if (x.grupo === "respuesta") {
      const c = charlaNormal(x);
      charlaNormal(x);
      // 22:00 en Santiago (silencio: espera a las 08:00); 20:00 en Bogotá (sale al tiro).
      juicio(x, c, "La limpieza sale $50.000.", t(10), 30, "Da solo los precios de la lista de servicios; si uno no está, dilo y ofrece consultarlo.");
      // La segunda, el lunes 21:00 en Santiago: solo la recibe el que dijo «Después».
      juicio(x, c, "El blanqueamiento sale $90.000.", t(33), 25, "No des precios que no estén en tu lista de servicios.");
    }
    if (x.grupo === "sin_responder") {
      x.convEsperando = conversacion(x, "Ana", "Pérez", [["INBOUND", "Hola, ¿tienen hora para mañana?", t(3)]], { ia: false });
      aviso(x, "conversation.unanswered", "Un cliente espera respuesta", t(3 + 5 / 60), { conversationId: x.convEsperando, link: null });
    }
    if (x.grupo === "creditos") {
      charlaNormal(x);
      sql.push(`INSERT INTO conversation_credit_lots (id, organization_id, source, amount, remaining, created_at) VALUES (${sqlStr(nid("lt"))}, ${sqlStr(x.orgId)}, 'bonus', 120, 120, ${sqlStr(t(-48))});`);
      // En Bogotá, a la medianoche (silencio): Convi lo acompaña a las 08:00.
      aviso(x, "credits.low", "Te quedan pocos créditos", t(x.tz === "America/Bogota" ? 14 : 5));
    }
    if (x.grupo === "tope") {
      charlaNormal(x);
      aviso(x, "ai.budget_warning", "Tu asistente va en el 80 % de su tope diario de IA", t(6));
      aviso(x, "ai.budget_reached", "Tu asistente llegó a su tope diario de IA", t(8));
    }
    if (x.grupo === "todo_junto") {
      const c = conversacion(x, "Marta", "Lagos", [["INBOUND", "¿Me pueden responder, por favor?", t(3)]], { ia: false });
      sql.push(`INSERT INTO conversation_credit_lots (id, organization_id, source, amount, remaining, created_at) VALUES (${sqlStr(nid("lt"))}, ${sqlStr(x.orgId)}, 'bonus', 80, 80, ${sqlStr(t(-48))});`);
      aviso(x, "conversation.unanswered", "Un cliente espera respuesta", t(3 + 5 / 60), { conversationId: c, link: null });
      aviso(x, "ai.budget_warning", "Tu asistente va en el 85 % de su tope diario de IA", t(3 + 5 / 60));
      aviso(x, "credits.low", "Te quedan pocos créditos", t(3 + 5 / 60));
    }
  }
  psql(sql.join("\n"));

  // 3) Las 48 h, en dos tramos, con el dueño actuando en medio.
  const correr = (desde, hasta) =>
    new Promise((ok, mal) =>
      execFile(
        "docker",
        ["exec", "-e", "CONVI_PROACTIVO=on", "-e", "CONVI_PROACTIVO_IA=heuristico", WORKER, "node", "/app/apps/worker/dist/convi-proactivo-cli.js", `--ahora=${desde}`, `--hasta=${hasta}`, "--paso-min=15", `--orgs=${ids.join(",")}`],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30 * 60_000 },
        (e, out, err) => (e ? mal(new Error(`${e.message} ${String(err).slice(0, 300)}`)) : ok(JSON.parse(String(out).split("\n").find((l) => l.startsWith("CONVI:"))?.slice(6) ?? "null"))),
      ),
    );
  const tramo1 = await correr(t(0), t(21));
  const propuestaDe = (x, kind) => psql(`SELECT id FROM convi_nudges WHERE organization_id=${sqlStr(x.orgId)} AND kind=${sqlStr(kind)} ORDER BY created_at ASC LIMIT 1;`);
  const aplicadas = [];
  for (const x of tenants.filter((y) => y.grupo === "lectura")) {
    const id = propuestaDe(x, "primeras_conversaciones");
    aplicadas.push({ x, r: id ? await http("POST", `/assistant/propuestas/${id}/aplicar`, { token: x.token }) : { status: 0, data: "sin propuesta" } });
  }
  const resp = tenants.filter((y) => y.grupo === "respuesta");
  const despues = await http("POST", `/assistant/propuestas/${propuestaDe(resp[0], "respuesta_deficiente")}/despues`, { token: resp[0].token });
  const descarta = await http("POST", `/assistant/propuestas/${propuestaDe(resp[1], "respuesta_deficiente")}/descartar`, { token: resp[1].token });
  const tramo2 = await correr(t(21.25), t(48));
  medidas.l1 = { tramo1, tramo2 };

  // 4) Lo que tenía que pasar.
  const filas = psqlFilas(
    `SELECT organization_id, kind, status, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), coalesce(message_id, ''), payload::text FROM convi_nudges WHERE organization_id IN ${sqlIn(ids)} ORDER BY created_at;`,
  ).map(([org, kind, status, creada, messageId, payload]) => ({ org, kind, status, creada, messageId, payload: JSON.parse(payload) }));
  const esperado = (x) =>
    ({
      sin_canal: { montaje_incompleto: 1 },
      sin_publicar: { montaje_incompleto: 1 },
      sin_prueba: { sin_prueba_real: 1 },
      lectura: { primeras_conversaciones: 2, resumen_semanal: 1 }, // la lectura + «publicar el ajuste» tras aplicarla
      respuesta: { respuesta_deficiente: x.i === 1 ? 2 : 1, resumen_semanal: 1 },
      sin_responder: { sin_responder: 1, resumen_semanal: 1 },
      creditos: { creditos: 1, resumen_semanal: 1 },
      tope: { tope_ia: 1, resumen_semanal: 1 },
      // Créditos (prioridad 4) no sale: las dos abiertas ocupan el cupo mientras dura su aviso (12 h).
      todo_junto: { sin_responder: 1, tope_ia: 1, resumen_semanal: 1 },
    })[x.grupo];
  const mal = [];
  for (const x of tenants) {
    const tiene = {};
    for (const f of filas.filter((f) => f.org === x.orgId)) tiene[f.kind] = (tiene[f.kind] ?? 0) + 1;
    const quiere = esperado(x);
    if (JSON.stringify(Object.entries(tiene).sort()) !== JSON.stringify(Object.entries(quiere).sort())) mal.push(`${x.grupo}#${x.i}: ${JSON.stringify(tiene)} ≠ ${JSON.stringify(quiere)}`);
  }
  CHECK(mal.length === 0, "CRITICO", "l1-cada-uno-lo-suyo", mal.length ? mal.slice(0, 6).join(" · ") : `${tenants.length}/${tenants.length} tenants con exactamente sus propuestas (${filas.length} en total)`, "cada tenant, las propuestas que su estado dicta");

  const tzDe = new Map(tenants.map((x) => [x.orgId, x.tz]));
  const horaLocal = (iso, tz) => Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hourCycle: "h23" }).format(new Date(iso)));
  const deNoche = filas.filter((f) => {
    const h = horaLocal(f.creada, tzDe.get(f.org));
    return h >= 22 || h < 8;
  });
  CHECK(deNoche.length === 0, "CRITICO", "l1-ninguna-de-noche", deNoche.length ? deNoche.slice(0, 3).map((f) => `${f.kind} ${f.creada} (${tzDe.get(f.org)})`).join(" · ") : `0 de ${filas.length} entre las 22:00 y las 08:00 de su tenant`, "0");
  const maxAbiertas = Math.max(tramo1?.maxAbiertasPorTenant ?? 99, tramo2?.maxAbiertasPorTenant ?? 99);
  // Exactamente 2: con `todo_junto` el cupo se llena; si el máximo fuera 1, el tope no se habría probado.
  CHECK(maxAbiertas === 2, "CRITICO", "l1-nunca-mas-de-2-abiertas", `máximo ${maxAbiertas} abiertas en un tenant, medido tras cada una de las ${(tramo1?.pasadas ?? 0) + (tramo2?.pasadas ?? 0)} pasadas`, "2 (se llena, nunca 3)");
  CHECK(!tramo1?.errores && !tramo2?.errores, "ALTO", "l1-sin-errores", `${(tramo1?.errores ?? "?")} + ${(tramo2?.errores ?? "?")} errores · pasada más lenta ${Math.max(tramo1?.msMax ?? 0, tramo2?.msMax ?? 0)} ms con ${tenants.length} tenants`, "0");

  // Cada propuesta del worker está en el hilo del dueño, como mensaje de Convi con su botón.
  const delWorker = filas.filter((f) => !f.payload?.texto?.startsWith("El ajuste quedó en borrador"));
  const enElHilo = psqlNum(
    `SELECT count(*) FROM convi_nudges n JOIN assistant_messages m ON m.id = n.message_id JOIN assistant_threads h ON h.id = m.thread_id WHERE n.organization_id IN ${sqlIn(ids)} AND m.role = 'assistant' AND h.user_id = n.user_id AND (n.status = 'informed' OR m.actions::text LIKE '%"propuesta"%');`,
  );
  CHECK(enElHilo === delWorker.length, "ALTO", "l1-en-el-hilo-de-convi", `${enElHilo}/${delWorker.length} propuestas como mensaje de Convi en el hilo del dueño (las abiertas, con su botón)`, `${delWorker.length}`);

  // Aplicar la lectura: borrador con el ajuste, la publicada intacta, y «publicar» listo con un botón.
  const okAplicar = aplicadas.filter(({ x, r }) => {
    if (r.status >= 300 || r.data?.ok !== true) return false;
    const borrador = psql(`SELECT system_prompt FROM agent_versions WHERE agent_id=${sqlStr(x.agentId)} AND status='DRAFT' ORDER BY version DESC LIMIT 1;`);
    const publicada = psql(`SELECT system_prompt FROM agent_versions WHERE agent_id=${sqlStr(x.agentId)} AND status='PUBLISHED' LIMIT 1;`);
    const seguimiento = psql(`SELECT payload->'accion'->>'accion' FROM convi_nudges WHERE organization_id=${sqlStr(x.orgId)} AND dedupe_key LIKE 'primeras_conversaciones:%:publicar' AND status='open';`);
    return borrador.includes("estacionamiento") && !publicada.includes("estacionamiento") && seguimiento === "publicar";
  }).length;
  CHECK(okAplicar === aplicadas.length && aplicadas.length === 5, "CRITICO", "l1-aplicar-deja-borrador-listo", `${okAplicar}/${aplicadas.length}: «Aplicar» dejó el ajuste en BORRADOR, la publicada intacta y «Probar y publicar» listo${aplicadas.find((a) => a.r.status >= 300) ? ` · ${JSON.stringify(aplicadas.find((a) => a.r.status >= 300).r.data).slice(0, 120)}` : ""}`, "5/5");

  // La respuesta mala de las 22:00 espera a las 08:00 (Santiago); en Bogotá eran las 20:00 y salió al tiro.
  const primera = (x, kind) => filas.find((f) => f.org === x.orgId && f.kind === kind);
  const santiagoResp = resp.filter((x) => x.tz === "America/Santiago");
  const alAlba = santiagoResp.filter((x) => primera(x, "respuesta_deficiente")?.creada === t(20).replace(".000", "")).length;
  const bogotaResp = resp.find((x) => x.tz === "America/Bogota");
  CHECK(alAlba === santiagoResp.length && primera(bogotaResp, "respuesta_deficiente")?.creada === t(10).replace(".000", ""), "ALTO", "l1-de-noche-espera-la-manana", `${alAlba}/${santiagoResp.length} en Santiago a las 08:00 del lunes; Bogotá: ${primera(bogotaResp, "respuesta_deficiente")?.creada}`, `${santiagoResp.length} a las ${t(20)} y Bogotá a las ${t(10)}`);
  CHECK(despues.data?.ok === true && descarta.data?.ok === true, "ALTO", "l1-despues-vuelve-no-me-interesa-calla", `«Después» → ${(filas.filter((f) => f.org === resp[0].orgId && f.kind === "respuesta_deficiente")).length} correcciones (vuelve con la nueva) · «No me interesa» → ${(filas.filter((f) => f.org === resp[1].orgId && f.kind === "respuesta_deficiente")).length} (calla 30 días)`, "2 y 1");

  // El cliente esperando: el diagnóstico decide la acción (IA pausada → retomarla), con su nombre.
  const esperando = tenants.filter((x) => x.grupo === "sin_responder").map((x) => primera(x, "sin_responder"));
  CHECK(esperando.every((f) => f?.payload?.accion?.tool === "retomarBotEnConversacion" && f.payload.texto.includes("Ana Pérez")), "ALTO", "l1-sin-responder-con-diagnostico", esperando.map((f) => f?.payload?.accion?.tool ?? f?.payload?.accion?.accion ?? "—").join(", "), "retomarBotEnConversacion ×5, con el nombre de la clienta");

  // Créditos: el saldo, sin «≈ N respuestas»; Bogotá (aviso a medianoche) a las 08:00 de Bogotá.
  const creditos = tenants.filter((x) => x.grupo === "creditos").map((x) => ({ x, f: primera(x, "creditos") }));
  const bogotaCred = creditos.find(({ x }) => x.tz === "America/Bogota")?.f;
  CHECK(creditos.every(({ f }) => f?.payload?.texto?.includes("Te quedan 120 créditos") && !/≈|respuestas/.test(f.payload.texto)) && bogotaCred && horaLocal(bogotaCred.creada, "America/Bogota") === 8, "ALTO", "l1-creditos-con-saldo-y-de-dia", `${creditos.filter(({ f }) => f?.payload?.texto?.includes("Te quedan 120 créditos")).length}/5 con el saldo · Bogotá a las ${bogotaCred ? horaLocal(bogotaCred.creada, "America/Bogota") : "—"}:00`, "5/5 y Bogotá a las 8:00");

  // El aviso sale por la cola de siempre (la campana del panel al menos).
  const avisos = async () => psqlNum(`SELECT count(*) FROM notifications WHERE organization_id IN ${sqlIn(ids)} AND type = 'convi.propuesta';`);
  const t0 = Date.now();
  while ((await avisos()) < delWorker.length && Date.now() - t0 < 60_000) await sleep(2000);
  CHECK((await avisos()) >= delWorker.length, "ALTO", "l1-aviso-por-la-cola", `${await avisos()} avisos «convi.propuesta» para ${delWorker.length} propuestas`, `≥ ${delWorker.length}`);
}

const OLAS = { l3, l4, l2, l1 };
const pedido = process.argv[2] ?? "all";
const aCorrer = pedido === "all" ? Object.keys(OLAS) : pedido.split(",");
for (const o of aCorrer) if (!OLAS[o]) {
  console.error(`ola desconocida: ${o}. Disponibles: ${Object.keys(OLAS).join(", ")}, all`);
  process.exit(2);
}

let error = null;
try {
  await puertaDeSeguridad();
  for (const o of aCorrer) {
    olaActual = o;
    await OLAS[o]();
  }
} catch (e) {
  error = e;
  console.error(`\n✖ la ola ${olaActual} abortó: ${e.message}`);
}

const archivo = join(OUT_DIR, "lanzamiento-resultados.json");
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
let fallo = !!error;
for (const o of aCorrer) {
  const rs = resultados.filter((r) => r.ola === o);
  const malos = rs.filter((r) => !r.ok && SEV_QUE_FALLA.has(r.sev));
  if (malos.length === 0 && rs.length > 0 && !(error && olaActual === o)) console.log(`${o}: OK ${rs.length} checks`);
  else {
    fallo = true;
    console.log(`${o}: ${malos.length} CRITICO/ALTO fallaron${error && olaActual === o ? " (y abortó)" : ""}`);
    for (const m of malos) console.log(`   [${m.sev}] ${m.id} — ${m.detalle} (esperado: ${m.esperado})`);
  }
}
process.exitCode = fallo ? 1 : 0;
