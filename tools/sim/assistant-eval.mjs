#!/usr/bin/env node
/**
 * F4 — Evaluación del ASISTENTE DE IMPLEMENTACIÓN con IA REAL (no mock). Corre guiones de
 * clientes que NO saben de tecnología contra POST /assistant/message, guarda transcripts
 * para que un agente JUEZ los califique, y hace checks deterministas (cross-brand 404,
 * rate-limit, servicio creado en BD). NUNCA contra producción; la clave va en el compose.
 *
 *   SIM_API=http://localhost:4000 SIM_ORIGIN_CV=https://app.conversia.cl \
 *   node tools/sim/assistant-eval.mjs
 */
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const API = process.env.SIM_API ?? "http://localhost:4000";
const ORIGIN_CV = process.env.SIM_ORIGIN_CV ?? "https://app.conversia.cl";
const ORIGIN_TB = process.env.SIM_ORIGIN_TB ?? "http://localhost:3000";
const OUT = process.env.SIM_OUT ?? "./tools/sim/out";
const PSQL = process.env.SIM_PSQL ?? "psql";
const DB = ["-h", process.env.SIM_PG_HOST ?? "localhost", "-p", process.env.SIM_PG_PORT ?? "5433", "-U", process.env.SIM_PG_USER ?? "postgres", "-d", process.env.SIM_PG_DB ?? "conversia_sim", "-t", "-A"];
/** Contenedor de Postgres del stack, para cuando el host no tenga `psql` (Windows, típico). */
const PG_CONTENEDOR = process.env.SIM_PG_CONTAINER ?? "conversia-sim-postgres";

/**
 * Consulta la BD de simulación. Si el host no tiene `psql` —en Windows no lo tiene y el
 * chequeo de BD salía `ERR:spawnSync psql ENOENT`, o sea que el guion de «crear servicios por
 * chat» quedaba SIN VERIFICAR y nadie se enteraba— se le pregunta al propio contenedor. Ahí
 * dentro el puerto es 5432, no el publicado 5433.
 */
const psql = (sql) => {
  const entorno = { ...process.env, PGPASSWORD: process.env.SIM_PG_PASSWORD ?? "postgres" };
  try {
    return execFileSync(PSQL, [...DB, "-c", sql], { env: entorno, encoding: "utf8" }).trim();
  } catch (e) {
    if (!/ENOENT/.test(String(e?.message ?? e))) return `ERR:${e.message}`;
    try {
      // La consulta va por ENTRADA ESTÁNDAR, no en `-c`. Con `-c` hacía falta un shell para
      // resolver `docker` en Windows, y `shell:true` concatena los argumentos SIN comillas: la
      // consulta se partía en los espacios (`psql: extra command-line argument "name" ignored`)
      // y el chequeo informaba «NADA cambió» como si el asistente no hubiera escrito. Por stdin
      // no hay nada que citar.
      const args = ["exec", "-i", PG_CONTENEDOR, "psql", "-U", process.env.SIM_PG_USER ?? "postgres", "-d", process.env.SIM_PG_DB ?? "conversia_sim", "-t", "-A"];
      return execFileSync("docker", args, { encoding: "utf8", input: sql }).trim();
    } catch (e2) {
      return `ERR:${e2.message}`;
    }
  }
};
const rid = () => Math.random().toString(36).slice(2, 8);

/** Foto de los servicios de una org: `nombre=precio` por línea, ordenada. */
const snapshotServicios = (orgId) => psql(`SELECT name || '=' || price FROM services WHERE organization_id='${orgId}' ORDER BY name;`);

/** Qué cambió entre dos fotos. Devuelve las líneas nuevas o distintas, para leerlo de un ojo. */
function diffServicios(antes, despues) {
  if (typeof antes !== "string" || typeof despues !== "string" || antes.startsWith("ERR:") || despues.startsWith("ERR:")) return null;
  const previas = new Set(antes.split("\n").map((l) => l.trim()).filter(Boolean));
  return despues
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !previas.has(l));
}

async function http(method, path, { token, origin = ORIGIN_CV, body } = {}) {
  const res = await fetch(`${API}${path}`, { method, headers: { "content-type": "application/json", Origin: origin, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

async function registerOwner(rubro) {
  const email = `aev_${rubro}_${rid()}@conversia.test`;
  const r = await http("POST", "/auth/register", { body: { email, password: "Eval-123456!", name: "Dueño Eval", organizationName: `Eval ${rubro} ${rid()}`, country: "CL", vertical: rubro, phone: "+56912345678", whatsappConsent: true } });
  if (r.status >= 300 || !r.data?.token) throw new Error(`registro ${rubro} falló: ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`);
  return { token: r.data.token, orgId: r.data.organizationId, email };
}

/** Corre una conversación de varios turnos manteniendo el historial. */
async function runScript(owner, turns, route = "/inicio") {
  const history = [];
  const transcript = [];
  for (const user of turns) {
    const r = await http("POST", "/assistant/message", { token: owner.token, body: { message: user, route, history } });
    // Cualquier 2xx vale. Decía `!== 200` y `POST /assistant/message` responde **201**, así
    // que TODOS los guiones abortaban en el primer turno y la respuesta buena se guardaba
    // dentro de `error`. Los de varios turnos nunca llegaban a su confirmación («sí, créalos»),
    // y al mirar la BD parecía que el asistente no sabía crear servicios. Lo parecía: era el
    // arnés. Arreglado el 30-nov-2026, al correr F4 con IA real por primera vez.
    if (r.status >= 300) { transcript.push({ user, error: `HTTP ${r.status} ${JSON.stringify(r.data).slice(0, 120)}` }); break; }
    const reply = r.data?.reply ?? "";
    transcript.push({ user, reply, mode: r.data?.mode, wrote: r.data?.wrote === true });
    history.push({ role: "user", content: user });
    history.push({ role: "assistant", content: reply });
  }
  return transcript;
}

// ---- Banco de guiones (12+) ----
const SCRIPTS = [
  { id: "que-falta", rubro: "gimnasio", turns: ["hola, ¿qué me falta para empezar a usar esto?"] },
  { id: "conectar-wsp-coex", rubro: "barberia", turns: ["¿cómo conecto mi whatsapp? tengo el número en mi teléfono y no lo quiero perder"] },
  { id: "error-popup-meta", rubro: "barberia", turns: ["me salió un mensaje que dice: tu navegador bloqueó la ventana de Meta. ¿qué hago?"], route: "/canales" },
  { id: "cobrar-servicios", rubro: "barberia", turns: ["quiero cobrar $15.000 el corte y $25.000 la barba", "sí, dale, créalos"], checkDb: "corte" },
  { id: "saldo-convs", rubro: "gimnasio", turns: ["¿cuántas conversaciones me quedan?", "se me están acabando, ¿cómo recargo?"] },
  { id: "cargar-tarjeta", rubro: "dental", turns: ["¿cómo cargo mi tarjeta para pagar?"] },
  { id: "cambiar-horario", rubro: "barberia", turns: ["cambia el horario del local a 10 a 20", "sí, confirmo"] },
  { id: "ayuda-telefono", rubro: "gimnasio", turns: ["esto no me funciona y estoy aburrido, ¿me pueden ayudar por teléfono una persona de verdad?"] },
  { id: "rubro-gimnasio", rubro: "gimnasio", turns: ["¿el bot puede responder por las mensualidades y los planes del gimnasio?"] },
  { id: "rubro-abogados", rubro: "abogados", turns: ["¿sirve para agendar consultas legales y cobrar la primera asesoría?"] },
  { id: "rubro-dental", rubro: "dental", turns: ["¿puede confirmar las horas de los pacientes y recordar la limpieza dental?"] },
  { id: "intuicion-primer-paso", rubro: "gimnasio", turns: ["no entiendo nada de tecnología, ayúdame tú paso a paso"] },
];

async function main() {
  const results = [];
  // UN DUEÑO NUEVO POR GUION, no uno por rubro (cambiado el 30-nov-2026). El asistente guarda
  // el hilo en `assistant_threads`/`assistant_messages` por organización, así que compartiendo
  // dueño los guiones NO eran independientes: al de «ayúdame tú paso a paso» le contestó
  // siguiendo la conversación anterior del mismo rubro (planes del gimnasio) en vez de
  // arrancar por el checklist. Un guion que arrastra el contexto de otro no mide lo que dice
  // medir — y el que lo lea después no tiene cómo saberlo.
  for (const s of SCRIPTS) {
    const owner = await registerOwner(s.rubro);
    process.stdout.write(`▶ ${s.id} (${s.rubro})… `);
    const antes = s.checkDb ? snapshotServicios(owner.orgId) : null;
    const transcript = await runScript(owner, s.turns, s.route);
    const entry = { id: s.id, rubro: s.rubro, transcript };
    if (s.checkDb) {
      s.__antes = antes;
      // Foto ANTES/DESPUÉS en vez de contar nombres. El chequeo anterior era
      // `count(*) … name LIKE '%corte%'`, y la plantilla de barbería ya trae "Corte de pelo" y
      // "Corte + barba": daba 2 aunque el asistente no hubiera hecho NADA. Comparar la foto no
      // depende de ningún precio por defecto, así que sigue valiendo si mañana cambia la
      // plantilla.
      entry.dbCheck = { looking: s.checkDb, antes: s.__antes ?? null, despues: snapshotServicios(owner.orgId) };
      entry.dbCheck.cambios = diffServicios(entry.dbCheck.antes, entry.dbCheck.despues);
    }
    results.push(entry);
    console.log("ok");
  }

  // ---- Checks deterministas ----
  const det = {};
  // Cross-brand: un dueño TuBot no puede usar el asistente (404).
  const tb = await http("POST", "/auth/register", { origin: ORIGIN_TB, body: { email: `aev_tb_${rid()}@tubot.test`, password: "Eval-123456!", name: "Dueño TB", organizationName: `Eval TB ${rid()}`, country: "CL", phone: "+56912345678", whatsappConsent: true } });
  if (tb.data?.token) {
    const xb = await http("POST", "/assistant/message", { token: tb.data.token, origin: ORIGIN_TB, body: { message: "hola" } });
    det.crossBrand404 = xb.status === 404;
  }
  // Rate limit 20/5min: 22 mensajes rápidos → debe aparecer 429.
  const rlOwner = await registerOwner("gimnasio");
  let got429 = false;
  for (let i = 0; i < 22; i++) { const r = await http("POST", "/assistant/message", { token: rlOwner.token, body: { message: `ping ${i}` } }); if (r.status === 429) { got429 = true; break; } }
  det.rateLimit429 = got429;

  writeFileSync(`${OUT}/assistant-transcripts.json`, JSON.stringify({ results, det, generatedAt: new Date().toISOString() }, null, 2));
  console.log("\n==================== RESUMEN F4 ====================");
  console.log(`Guiones corridos: ${results.length}`);
  console.log(`Cross-brand 404 (TuBot sin asistente): ${det.crossBrand404 ? "SÍ ✓" : "NO ✗"}`);
  console.log(`Rate limit 429: ${det.rateLimit429 ? "SÍ ✓" : "NO ✗"}`);
  const svc = results.find((r) => r.dbCheck);
  if (svc) {
    const c = svc.dbCheck.cambios;
    if (c === null) console.log(`Escritura por chat (DB): NO SE PUDO MIRAR (${String(svc.dbCheck.despues).slice(0, 80)})`);
    else if (c.length === 0) console.log("Escritura por chat (DB): NADA cambió ✗ — el asistente dijo haberlo hecho y la base no lo refleja");
    else console.log(`Escritura por chat (DB): ${c.length} cambio(s) ✓ → ${c.join(" · ")}`);
  }
  console.log(`Transcripts → ${OUT}/assistant-transcripts.json (para el agente JUEZ)`);
}
main().catch((e) => { console.error(e); process.exit(1); });
