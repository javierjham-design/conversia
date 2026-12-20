#!/usr/bin/env node
/**
 * PRUEBAS DE CARGA DE LOS AJUSTES DE LANZAMIENTO (dic-2026, `docs/CHECKLIST_LANZAMIENTO_2026-12.md`):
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
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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

// ───────────────────────── http ─────────────────────────
/** Sin reintentos a propósito: reintentar un POST que quizá llegó contaría un borrador dos veces. */
async function http(method, path, { body, headers = {} } = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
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

// ═════════════════════════ ejecución ═════════════════════════
const OLAS = { l3 };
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
