/**
 * VIGILANTE V1 (ADR-26) — lo que arma la pantalla `/admin/vigilante`, en funciones PURAS: el
 * controlador solo junta los datos (base, Redis, GitHub) y llama a estas. Viven aparte para que su
 * prueba no tenga que importar Nest, Prisma ni las colas.
 */
import type { ChequeosDeEstado } from "../health-estado";

export type Semaforo = "verde" | "amarillo" | "rojo" | "gris";

// ───────────────────────── salud ─────────────────────────

/** Nombre en español de cada chequeo de `/health/status`. Uno nuevo sin nombre sale con su clave. */
export const NOMBRE_DEL_CHEQUEO: Record<string, string> = {
  database: "Base de datos",
  redis: "Redis",
  worker: "Worker (latido)",
  queues: "Colas de trabajo",
  canary: "Canario del bot de TuBot",
  whatsappToken: "Tokens de WhatsApp",
  dbRole: "Aislamiento entre clientes",
  ai: "Proveedor de IA",
  convi: "Convi (copiloto)",
};

export function chequeosParaPantalla(checks: ChequeosDeEstado) {
  return Object.entries(checks).map(([clave, c]) => ({
    clave,
    nombre: NOMBRE_DEL_CHEQUEO[clave] ?? clave,
    semaforo: (c.ok ? "verde" : "rojo") as Semaforo,
    detalle: c.detail === undefined ? null : String(c.detail),
  }));
}

// ───────────────────────── workflows de GitHub ─────────────────────────

export interface WorkflowVigilado {
  archivo: string;
  nombre: string;
  /** Cada cuánto debería correr. Pasado 1,5 veces eso sin una corrida, está «atrasado». */
  cadaHoras: number;
}
export const WORKFLOWS_VIGILADOS: WorkflowVigilado[] = [
  { archivo: "smoke-prod.yml", nombre: "Humo de producción", cadaHoras: 24 },
  { archivo: "auditoria-creditos.yml", nombre: "Auditoría de créditos", cadaHoras: 24 },
  { archivo: "e2e-dueno.yml", nombre: "E2E «como el dueño»", cadaHoras: 24 },
];

/** Lo que importa de una corrida de la API de GitHub (`/actions/workflows/:f/runs`). */
export interface CorridaDeWorkflow {
  status: string | null; // queued | in_progress | completed
  conclusion: string | null; // success | failure | cancelled | …
  createdAt: string | null;
  url: string | null;
}

/** El semáforo de un workflow vigilado según su última corrida en `main`. PURA. */
export function estadoDeWorkflow(w: WorkflowVigilado, corrida: CorridaDeWorkflow | null, ahora: number): { semaforo: Semaforo; texto: string; haceHoras: number | null } {
  if (!corrida || !corrida.createdAt) return { semaforo: "gris", texto: "Sin corridas registradas", haceHoras: null };
  const haceHoras = Math.round(((ahora - Date.parse(corrida.createdAt)) / 3_600_000) * 10) / 10;
  if (corrida.status !== "completed") return { semaforo: "amarillo", texto: "Corriendo ahora", haceHoras };
  if (corrida.conclusion !== "success") return { semaforo: "rojo", texto: `Última corrida: ${corrida.conclusion === "failure" ? "falló" : (corrida.conclusion ?? "sin resultado")}`, haceHoras };
  if (haceHoras > w.cadaHoras * 1.5) return { semaforo: "amarillo", texto: `Verde, pero no corre hace ${Math.round(haceHoras)} h`, haceHoras };
  return { semaforo: "verde", texto: "Última corrida en verde", haceHoras };
}

// ───────────────────────── métricas por hora ─────────────────────────

export interface FilaDeMetrica {
  hour: Date;
  organizationId: string | null;
  inbound: number;
  botReplied: number;
  humanReplied: number;
  p50ReplyMs: number | null;
  sendFailed: number;
  api5xx: number;
  jobsFailed: number;
  aiCostUsd: number;
}

export interface Totales {
  inbound: number;
  botReplied: number;
  humanReplied: number;
  sendFailed: number;
  aiCostUsd: number;
  api5xx: number;
  jobsFailed: number;
  /** Mediana de la hora (hora en curso) o la PEOR mediana horaria (24 h): no se promedian medianas. */
  p50ReplyMs: number | null;
}

const vacio = (): Totales => ({ inbound: 0, botReplied: 0, humanReplied: 0, sendFailed: 0, aiCostUsd: 0, api5xx: 0, jobsFailed: 0, p50ReplyMs: null });
const peor = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

/**
 * Junta las filas de 24 h en lo que muestra la pantalla. PURA.
 *
 * - Los totales de MENSAJES y COSTO salen de las filas de las organizaciones de la marca del super
 *   admin (aislamiento por marca, D8): la fila de plataforma suma todas las marcas.
 * - 5xx y jobs fallidos no son de ninguna organización: salen de la fila de plataforma.
 * - La mediana: la de la hora en curso tal cual; en 24 h, la PEOR hora (una mediana de medianas no
 *   significa nada, y lo que el dueño quiere saber es si hubo una hora mala).
 */
export function resumirMetricas(filas: FilaDeMetrica[], orgsDeLaMarca: Set<string>, horaActual: Date, nombres: Map<string, string>) {
  const enCurso = vacio();
  const dia = vacio();
  const porTenant = new Map<string, Totales & { organizationId: string; nombre: string }>();
  const ts = horaActual.getTime();
  let horasConDatos = 0;

  for (const f of filas) {
    const esActual = f.hour.getTime() === ts;
    if (f.organizationId === null) {
      horasConDatos++;
      dia.api5xx += f.api5xx;
      dia.jobsFailed += f.jobsFailed;
      if (esActual) {
        enCurso.api5xx = f.api5xx;
        enCurso.jobsFailed = f.jobsFailed;
      }
      continue;
    }
    if (!orgsDeLaMarca.has(f.organizationId)) continue;
    for (const t of esActual ? [enCurso, dia] : [dia]) {
      t.inbound += f.inbound;
      t.botReplied += f.botReplied;
      t.humanReplied += f.humanReplied;
      t.sendFailed += f.sendFailed;
      t.aiCostUsd += f.aiCostUsd;
    }
    if (esActual) enCurso.p50ReplyMs = peor(enCurso.p50ReplyMs, f.p50ReplyMs);
    dia.p50ReplyMs = peor(dia.p50ReplyMs, f.p50ReplyMs);
    let t = porTenant.get(f.organizationId);
    if (!t) {
      t = { ...vacio(), organizationId: f.organizationId, nombre: nombres.get(f.organizationId) ?? f.organizationId };
      porTenant.set(f.organizationId, t);
    }
    t.inbound += f.inbound;
    t.botReplied += f.botReplied;
    t.humanReplied += f.humanReplied;
    t.sendFailed += f.sendFailed;
    t.aiCostUsd += f.aiCostUsd;
    t.p50ReplyMs = peor(t.p50ReplyMs, f.p50ReplyMs);
  }
  const redondear = (t: Totales) => ({ ...t, aiCostUsd: Math.round(t.aiCostUsd * 10_000) / 10_000 });
  return {
    horaEnCurso: { desde: horaActual.toISOString(), ...redondear(enCurso) },
    ultimas24h: { ...redondear(dia), horasConDatos },
    porTenant: [...porTenant.values()]
      .map(redondear)
      .sort((a, b) => b.inbound - a.inbound || b.sendFailed - a.sendFailed)
      .slice(0, 25) as Array<Totales & { organizationId: string; nombre: string }>,
  };
}

// ───────────────────────── consolidación y canario ─────────────────────────

/** ¿La consolidación del worker está al día? Corre cada 5 min: pasados 15 sin pasada, algo anda mal. PURA. */
export function estadoDeConsolidacion(ultimaTs: number | null, ahora: number): { semaforo: Semaforo; texto: string } {
  if (ultimaTs === null) return { semaforo: "amarillo", texto: "Todavía no corrió ninguna consolidación" };
  const min = Math.round((ahora - ultimaTs) / 60_000);
  if (min > 15) return { semaforo: "rojo", texto: `La última consolidación fue hace ${min} min (debería correr cada 5)` };
  return { semaforo: "verde", texto: min <= 1 ? "Al día (hace un momento)" : `Al día (hace ${min} min)` };
}

/** El canario de TuBot (`conversia:health:canary`): verde, rojo o viejo (debería correr cada 15 min). PURA. */
export function estadoDelCanario(raw: { ok: boolean; ts: number; detail: string } | null, ahora: number): { semaforo: Semaforo; texto: string; ts: number | null } {
  if (!raw) return { semaforo: "gris", texto: "Sin datos aún", ts: null };
  const min = Math.round((ahora - raw.ts) / 60_000);
  if (min > 25) return { semaforo: "amarillo", texto: `Sin correr hace ${min} min`, ts: raw.ts };
  return raw.ok ? { semaforo: "verde", texto: `Responde bien (${raw.detail})`, ts: raw.ts } : { semaforo: "rojo", texto: `Falló: ${raw.detail}`, ts: raw.ts };
}

// ───────────────────────── calidad de los bots (V2) ─────────────────────────

export interface JuicioDeCalidad {
  id: string;
  organizationId: string;
  conversationId: string;
  score: number;
  flags: string[];
  motivo: string;
  createdAt: Date;
}

/** El semáforo de la nota de un tenant: rojo con la misma regla que abre la excepción. PURA. */
export function semaforoDeCalidad(promedio: number | null, juicios: number): Semaforo {
  if (promedio === null || juicios === 0) return "gris";
  if (juicios >= 10 && promedio < 70) return "rojo";
  return promedio < 80 ? "amarillo" : "verde";
}

/**
 * La nota por tenant (24 h y 7 días), las banderas más frecuentes y las peores respuestas de 24 h,
 * acotado a la marca del super admin. PURA.
 */
export function resumirCalidad(juicios: JuicioDeCalidad[], orgsDeLaMarca: Set<string>, nombres: Map<string, string>, ahora: number) {
  const hace24h = ahora - 24 * 3_600_000;
  const porTenant = new Map<string, { s24: number; n24: number; s7: number; n7: number }>();
  const flags = new Map<string, number>();
  const del24: JuicioDeCalidad[] = [];
  for (const j of juicios) {
    if (!orgsDeLaMarca.has(j.organizationId)) continue;
    const t = porTenant.get(j.organizationId) ?? { s24: 0, n24: 0, s7: 0, n7: 0 };
    t.s7 += j.score;
    t.n7++;
    if (j.createdAt.getTime() >= hace24h) {
      t.s24 += j.score;
      t.n24++;
      del24.push(j);
      for (const f of j.flags) flags.set(f, (flags.get(f) ?? 0) + 1);
    }
    porTenant.set(j.organizationId, t);
  }
  const prom = (s: number, n: number) => (n ? Math.round((s / n) * 10) / 10 : null);
  const total24 = del24.length;
  return {
    juicios24h: total24,
    promedio24h: prom(del24.reduce((s, j) => s + j.score, 0), total24),
    porTenant: [...porTenant.entries()]
      .map(([organizationId, t]) => ({
        organizationId,
        nombre: nombres.get(organizationId) ?? organizationId,
        promedio24h: prom(t.s24, t.n24),
        juicios24h: t.n24,
        promedio7d: prom(t.s7, t.n7),
        juicios7d: t.n7,
        semaforo: semaforoDeCalidad(prom(t.s24, t.n24), t.n24),
      }))
      // Lo peor arriba: un tenant sin juicios de 24 h va al final.
      .sort((a, b) => (a.promedio24h ?? 101) - (b.promedio24h ?? 101) || b.juicios24h - a.juicios24h),
    flags24h: [...flags.entries()].map(([flag, veces]) => ({ flag, veces })).sort((a, b) => b.veces - a.veces),
    peores: [...del24]
      .sort((a, b) => a.score - b.score || b.createdAt.getTime() - a.createdAt.getTime())
      .slice(0, 5)
      .map((j) => ({ id: j.id, organizationId: j.organizationId, nombre: nombres.get(j.organizationId) ?? j.organizationId, score: j.score, flags: j.flags, motivo: j.motivo, createdAt: j.createdAt.toISOString() })),
  };
}

/** El estado del juez según su última pasada (`conversia:vigilante:juez:ultima`). PURA. */
export function estadoDelJuez(raw: { ts: number; juzgadas: number; candidatas: number; modo: string; topeUsd: number; gastadoHoyUsd: number; topeAlcanzado: boolean } | null, ahora: number): { semaforo: Semaforo; texto: string; modo: string | null; topeUsd: number | null; gastadoHoyUsd: number | null } {
  if (!raw) return { semaforo: "gris", texto: "Todavía no corrió (corre cada hora)", modo: null, topeUsd: null, gastadoHoyUsd: null };
  const min = Math.round((ahora - raw.ts) / 60_000);
  const base = { modo: raw.modo, topeUsd: raw.topeUsd, gastadoHoyUsd: raw.gastadoHoyUsd };
  if (raw.topeAlcanzado) return { semaforo: "amarillo", texto: `Paró por el tope diario de IA (US$ ${raw.topeUsd})`, ...base };
  if (min > 150) return { semaforo: "rojo", texto: `No corre hace ${Math.round(min / 60)} h (debería cada hora)`, ...base };
  const modo = raw.modo === "excepciones" ? "abre excepciones" : "solo registra (sin abrir excepciones)";
  return { semaforo: "verde", texto: `Última pasada hace ${min} min: ${raw.juzgadas} de ${raw.candidatas} respuestas juzgadas · ${modo}`, ...base };
}

// ───────────────────────── canario por tenant y batería del vendedor (V3) ─────────────────────────

export interface ResumenDeCanarios {
  ts: number;
  tenants: number;
  corridos: number;
  ok: number;
  fallan: Array<{ organizationId: string; nombre: string; detalle: string; fallosSeguidos: number }>;
  topeAlcanzado: boolean;
}

/**
 * El canario por tenant (corre cada 30 min). Los que fallan se muestran solo si son de la marca del
 * super admin (D8); el conteo general es de la plataforma. PURA.
 */
export function estadoDeCanarios(raw: ResumenDeCanarios | null, orgsDeLaMarca: Set<string>, ahora: number) {
  if (!raw) return { semaforo: "gris" as Semaforo, texto: "Todavía no corrió (corre cada 30 min)", fallan: [] as ResumenDeCanarios["fallan"] };
  const fallan = raw.fallan.filter((f) => orgsDeLaMarca.has(f.organizationId));
  const min = Math.round((ahora - raw.ts) / 60_000);
  if (min > 70) return { semaforo: "rojo" as Semaforo, texto: `No corre hace ${min} min (debería cada 30)`, fallan };
  const base = `${raw.ok} de ${raw.corridos} tenants responden bien (hace ${min} min)`;
  if (raw.topeAlcanzado) return { semaforo: "amarillo" as Semaforo, texto: `${base} · paró por el tope diario de IA`, fallan };
  if (fallan.some((f) => f.fallosSeguidos >= 2)) return { semaforo: "rojo" as Semaforo, texto: `${base} · ${fallan.length} con problemas`, fallan };
  if (fallan.length) return { semaforo: "amarillo" as Semaforo, texto: `${base} · ${fallan.length} fallaron una vez`, fallan };
  return { semaforo: "verde" as Semaforo, texto: base, fallan };
}

export interface ResultadoDeBateria {
  ts: number;
  ok: boolean;
  sinVendedor: boolean;
  topeAlcanzado: boolean;
  fallosSeguidos: number;
  escenarios: Array<{ id: string; nombre: string; ok: boolean; motivo: string }>;
}

/** La batería horaria del bot vendedor. PURA. */
export function estadoDeLaBateria(raw: ResultadoDeBateria | null, ahora: number) {
  const escenarios = raw?.escenarios.map((e) => ({ id: e.id, nombre: e.nombre, ok: e.ok, motivo: e.motivo })) ?? [];
  if (!raw) return { semaforo: "gris" as Semaforo, texto: "Todavía no corrió (corre cada hora)", ts: null, escenarios };
  if (raw.sinVendedor) return { semaforo: "gris" as Semaforo, texto: "No hay bot vendedor configurado (VIGILANTE_VENDEDOR) o no tiene versión publicada", ts: raw.ts, escenarios };
  const min = Math.round((ahora - raw.ts) / 60_000);
  if (min > 150) return { semaforo: "rojo" as Semaforo, texto: `No corre hace ${Math.round(min / 60)} h (debería cada hora)`, ts: raw.ts, escenarios };
  if (raw.topeAlcanzado) return { semaforo: "amarillo" as Semaforo, texto: "Paró por el tope diario de IA del vigilante", ts: raw.ts, escenarios };
  const bien = escenarios.filter((e) => e.ok).length;
  if (raw.ok) return { semaforo: "verde" as Semaforo, texto: `${bien} de ${escenarios.length} escenarios bien (hace ${min} min)`, ts: raw.ts, escenarios };
  const mal = escenarios.filter((e) => !e.ok).map((e) => e.nombre.toLowerCase()).join(", ");
  return { semaforo: (raw.fallosSeguidos >= 2 ? "rojo" : "amarillo") as Semaforo, texto: `Falla: ${mal}${raw.fallosSeguidos >= 2 ? ` (${raw.fallosSeguidos} horas seguidas)` : ""}`, ts: raw.ts, escenarios };
}

// ───────────────────────── autocorrección (V4) ─────────────────────────

export interface AccionDeAutocorreccion {
  id: string;
  rule: string;
  target: string;
  reason: string;
  result: string;
  dryRun: boolean;
  detail: string | null;
  startedAt: Date;
  resolved: boolean | null;
  escalatedAt: Date | null;
}

/** Nombre en español de cada regla de la lista blanca. */
export const NOMBRE_DE_LA_REGLA: Record<string, string> = {
  servicio_atrasado: "Servicio atrás de main",
  worker_sin_latido: "Worker sin latido",
  job_transitorio: "Job con error transitorio",
  turno_sin_responder: "Turno sin responder",
  token_caido: "Token caído",
  ia_degradada: "IA degradada",
  cola_atascada: "Cola atascada",
};

/**
 * El estado de la autocorrección: en qué modo está (en seco las primeras 48 h), si puede tocar Railway,
 * las últimas acciones y lo de 24 h. Rojo si algo se escaló (no resolvió) o falló en 24 h. PURA.
 */
export function estadoDeAutocorreccion(
  worker: { ts: number; autofix: boolean; railway: boolean } | null,
  latido: { ts: number; autofix: boolean } | null,
  acciones: AccionDeAutocorreccion[],
  ahora: number,
) {
  const hace24h = ahora - 24 * 3_600_000;
  const dia = acciones.filter((a) => a.startedAt.getTime() >= hace24h);
  const cuenta = (res: string) => dia.filter((a) => a.result === res).length;
  const escaladas = dia.filter((a) => a.escalatedAt).length;
  const resumen = { hechas: cuenta("hecho"), enSeco: cuenta("en_seco"), fallidas: cuenta("fallo"), omitidas: cuenta("omitido_tope"), alertas: cuenta("alerta") + cuenta("degradado_a_alerta"), escaladas };
  const ultimas = acciones.slice(0, 50).map((a) => ({ ...a, nombre: NOMBRE_DE_LA_REGLA[a.rule] ?? a.rule, startedAt: a.startedAt.toISOString(), escalatedAt: a.escalatedAt?.toISOString() ?? null }));
  if (!worker) return { semaforo: "gris" as Semaforo, texto: "Todavía no corrió (corre cada minuto)", modo: null, railway: null, resumen, ultimas };
  const min = Math.round((ahora - worker.ts) / 60_000);
  const modo = worker.autofix ? "actuando" : "en_seco";
  const sinLatidoApi = !latido || ahora - latido.ts > 5 * 60_000;
  const textoModo = worker.autofix ? "Corrige sola (VIGILANTE_AUTOFIX=true)" : "En seco: registra lo que haría, sin hacerlo";
  const notas = [textoModo, worker.railway ? null : "sin RAILWAY_TOKEN: no puede redesplegar ni reiniciar", sinLatidoApi ? "la regla del latido (API) no corre" : null].filter(Boolean).join(" · ");
  if (min > 5) return { semaforo: "rojo" as Semaforo, texto: `No corre hace ${min} min (debería cada minuto)`, modo, railway: worker.railway, resumen, ultimas };
  if (escaladas || resumen.fallidas) return { semaforo: "rojo" as Semaforo, texto: `${notas} · ${escaladas + resumen.fallidas} acción(es) sin resolver en 24 h`, modo, railway: worker.railway, resumen, ultimas };
  if (!worker.railway || sinLatidoApi) return { semaforo: "amarillo" as Semaforo, texto: notas, modo, railway: worker.railway, resumen, ultimas };
  return { semaforo: "verde" as Semaforo, texto: notas, modo, railway: worker.railway, resumen, ultimas };
}

// ───────────────────────── resumen diario (V5) ─────────────────────────

/** ¿Salió el resumen de las 08:00? Rojo si no salió o si hace más de 26 h que no sale. PURA. */
export function estadoDelResumenDiario(raw: { ts: number; asunto: string; ok: boolean } | null, ahora: number): { semaforo: Semaforo; texto: string } {
  if (!raw) return { semaforo: "gris", texto: "Todavía no salió ninguno (sale a las 08:00 de Chile)" };
  const h = Math.round((ahora - raw.ts) / 3_600_000);
  if (!raw.ok) return { semaforo: "rojo", texto: "El último no salió: revisa OPS_ALERT_EMAIL y RESEND_API_KEY en el worker" };
  if (h > 26) return { semaforo: "rojo", texto: `No sale hace ${h} h (debería cada mañana)` };
  const hora = new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(raw.ts));
  return { semaforo: "verde", texto: `Salió el ${hora}: «${raw.asunto}»` };
}

/** El semáforo general de la pantalla: el peor de todos. PURA. */
export function peorSemaforo(lista: Semaforo[]): Semaforo {
  if (lista.includes("rojo")) return "rojo";
  if (lista.includes("amarillo")) return "amarillo";
  if (lista.length && lista.every((s) => s === "gris")) return "gris";
  return "verde";
}
