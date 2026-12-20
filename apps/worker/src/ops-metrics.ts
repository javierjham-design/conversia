import type IORedis from "ioredis";
import { Prisma, getAdminPrisma } from "@conversia/database";
import { OPS_COUNTER_TTL_SECONDS, OPS_METRICS_LAST_KEY, api5xxRedisKey, jobsFailedRedisKey } from "@conversia/types";

/**
 * VIGILANTE V1 (ADR-26) — MÉTRICAS POR HORA.
 *
 * Cada 5 min consolida en `ops_metrics_hourly` la hora en curso y la anterior (la anterior se
 * cierra en la primera pasada de la hora nueva: lo que entró entre la última pasada y el cambio
 * de hora quedaría fuera si solo se mirara la hora en curso). Todo sale de lo que YA existe:
 *
 *   - `messages`: entrantes, respuestas del bot (`AGENT`, públicas, no borradores del copiloto),
 *     respuestas de humanos (`USER`, públicas), envíos fallidos (`FAILED`) y la mediana del tiempo
 *     entre un mensaje del cliente y la siguiente respuesta (bot o humano) en su conversación.
 *   - `ai_requests`: costo de IA de la hora.
 *   - Redis: 5xx de la API (los cuenta su filtro de excepciones) y jobs que agotaron sus intentos
 *     (los cuenta este worker al fallar), que no son de ninguna organización.
 *
 * Una fila por organización CON tráfico y una fila de plataforma (`organization_id` NULL) con los
 * totales. Recalcular una hora pisa sus números: el upsert es idempotente, así que dos réplicas
 * del worker o una pasada repetida no duplican nada.
 */
export const HORA_MS = 3_600_000;
export const CADA_MS = 5 * 60_000;
export const ULTIMA_KEY = OPS_METRICS_LAST_KEY;
const LOCK_KEY = "conversia:ops-metrics:lock";

export function inicioDeHora(d: Date): Date {
  return new Date(Math.floor(d.getTime() / HORA_MS) * HORA_MS);
}

/** Las horas que toca consolidar en una pasada: la anterior y la en curso. PURA. */
export function horasAConsolidar(ahora: Date): Date[] {
  const actual = inicioDeHora(ahora);
  return [new Date(actual.getTime() - HORA_MS), actual];
}

export interface ConteoDeOrg {
  organizationId: string;
  inbound: number;
  botReplied: number;
  humanReplied: number;
  sendFailed: number;
}
export interface FilaDeOrg extends ConteoDeOrg {
  p50ReplyMs: number | null;
  aiCostUsd: number;
}
export interface FilaDePlataforma extends Omit<FilaDeOrg, "organizationId"> {
  api5xx: number;
  jobsFailed: number;
}

/**
 * Junta lo que devolvieron las tres consultas en las filas que se guardan. PURA.
 *
 * - Una org aparece si tuvo ALGO en la hora (un mensaje o un centavo de IA). Una org sin tráfico
 *   no tiene fila: así «cero» y «no hay datos» no se confunden con una fila de ceros por cada
 *   organización de la plataforma.
 * - La fila de plataforma va SIEMPRE, aunque todo sea cero: la pantalla distingue «la hora
 *   estuvo quieta» de «la consolidación no corrió».
 * - La mediana de la plataforma viene de la base (no se puede promediar medianas por org).
 */
export function combinarFilas(
  conteos: ConteoDeOrg[],
  medianas: Map<string | null, number>,
  costos: Map<string, number>,
  contadores: { api5xx: number; jobsFailed: number },
): { orgs: FilaDeOrg[]; plataforma: FilaDePlataforma } {
  const porOrg = new Map<string, FilaDeOrg>();
  const fila = (organizationId: string): FilaDeOrg => {
    let f = porOrg.get(organizationId);
    if (!f) {
      f = { organizationId, inbound: 0, botReplied: 0, humanReplied: 0, sendFailed: 0, p50ReplyMs: null, aiCostUsd: 0 };
      porOrg.set(organizationId, f);
    }
    return f;
  };
  for (const c of conteos) Object.assign(fila(c.organizationId), c);
  for (const [org, usd] of costos) if (usd > 0) fila(org).aiCostUsd = usd;
  for (const [org, ms] of medianas) if (org !== null && porOrg.has(org)) porOrg.get(org)!.p50ReplyMs = Math.round(ms);

  const orgs = [...porOrg.values()].filter((f) => f.inbound + f.botReplied + f.humanReplied + f.sendFailed > 0 || f.aiCostUsd > 0);
  const suma = (k: "inbound" | "botReplied" | "humanReplied" | "sendFailed" | "aiCostUsd") => orgs.reduce((s, f) => s + f[k], 0);
  const p50 = medianas.get(null);
  return {
    orgs,
    plataforma: {
      inbound: suma("inbound"),
      botReplied: suma("botReplied"),
      humanReplied: suma("humanReplied"),
      sendFailed: suma("sendFailed"),
      aiCostUsd: Math.round(suma("aiCostUsd") * 1e6) / 1e6,
      p50ReplyMs: p50 === undefined ? null : Math.round(p50),
      api5xx: contadores.api5xx,
      jobsFailed: contadores.jobsFailed,
    },
  };
}

/**
 * ¿Este fallo es el DEFINITIVO del job? BullMQ emite `failed` en cada intento, también en los que
 * va a reintentar; contar esos inflaría la métrica con fallos que se arreglaron solos. Es definitivo
 * si agotó sus intentos o si BullMQ ya lo dio por terminado (`finishedOn`, que solo pone cuando no
 * reintenta: un `UnrecoverableError` lo termina aunque le queden intentos). PURA.
 */
export function esFalloDefinitivo(job: { attemptsMade?: number; finishedOn?: number; opts?: { attempts?: number } } | undefined | null): boolean {
  if (!job) return true; // sin job no hay reintento posible
  if (typeof job.finishedOn === "number") return true;
  return (job.attemptsMade ?? 0) >= (job.opts?.attempts ?? 1);
}

/** Suma un job fallido del todo al contador de la hora (hash por cola). Best-effort, nunca lanza. */
export async function contarJobFallido(
  redis: Pick<IORedis, "hincrby" | "expire">,
  cola: string,
  job: Parameters<typeof esFalloDefinitivo>[0],
  ahora = new Date(),
): Promise<boolean> {
  if (!esFalloDefinitivo(job)) return false;
  try {
    const key = jobsFailedRedisKey(ahora);
    await redis.hincrby(key, cola, 1);
    await redis.expire(key, OPS_COUNTER_TTL_SECONDS);
    return true;
  } catch {
    return false;
  }
}

/** Lee los contadores de Redis de una hora. Si Redis falla, cero (la fila igual se guarda). */
export async function leerContadores(redis: Pick<IORedis, "get" | "hvals">, hora: Date): Promise<{ api5xx: number; jobsFailed: number }> {
  const [api, jobs] = await Promise.all([
    redis.get(api5xxRedisKey(hora)).catch(() => null),
    redis.hvals(jobsFailedRedisKey(hora)).catch(() => [] as string[]),
  ]);
  return { api5xx: Number(api ?? 0) || 0, jobsFailed: (jobs ?? []).reduce((s, v) => s + (Number(v) || 0), 0) };
}

type Admin = ReturnType<typeof getAdminPrisma>;

/** Las tres consultas de una hora, en paralelo. Solo lecturas con el cliente admin (cruzan orgs). */
async function leerHora(admin: Admin, desde: Date, hasta: Date) {
  const [conteos, medianas, costos] = await Promise.all([
    admin.$queryRaw<Array<{ organization_id: string; inbound: number; bot_replied: number; human_replied: number; send_failed: number }>>`
      SELECT organization_id,
             count(*) FILTER (WHERE direction = 'INBOUND')::int AS inbound,
             count(*) FILTER (WHERE direction = 'OUTBOUND' AND author_type = 'AGENT' AND visibility = 'PUBLIC' AND status <> 'SUGGESTED')::int AS bot_replied,
             count(*) FILTER (WHERE direction = 'OUTBOUND' AND author_type = 'USER' AND visibility = 'PUBLIC')::int AS human_replied,
             count(*) FILTER (WHERE direction = 'OUTBOUND' AND status = 'FAILED')::int AS send_failed
        FROM messages
       WHERE created_at >= ${desde} AND created_at < ${hasta}
       GROUP BY organization_id`,
    // Mediana por org Y de toda la plataforma en una sola pasada (GROUPING SETS: el conjunto vacío
    // es el total). Por cada mensaje del cliente, la PRIMERA respuesta pública posterior en su
    // conversación; los que nunca tuvieron respuesta no cuentan (eso lo vigila el scan de
    // sin-responder). La respuesta puede caer en la hora siguiente: por eso la hora anterior se
    // vuelve a consolidar.
    admin.$queryRaw<Array<{ organization_id: string | null; p50: number | null }>>`
      SELECT e.organization_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY e.ms) AS p50
        FROM (
          SELECT i.organization_id, EXTRACT(EPOCH FROM (r.created_at - i.created_at)) * 1000 AS ms
            FROM messages i
            CROSS JOIN LATERAL (
              SELECT o.created_at FROM messages o
               WHERE o.organization_id = i.organization_id AND o.conversation_id = i.conversation_id
                 AND o.created_at > i.created_at AND o.direction = 'OUTBOUND' AND o.visibility = 'PUBLIC'
                 AND o.author_type IN ('AGENT', 'USER') AND o.status <> 'SUGGESTED'
               ORDER BY o.created_at ASC
               LIMIT 1
            ) r
           WHERE i.created_at >= ${desde} AND i.created_at < ${hasta} AND i.direction = 'INBOUND'
        ) e
       GROUP BY GROUPING SETS ((e.organization_id), ())`,
    admin.$queryRaw<Array<{ organization_id: string; usd: Prisma.Decimal | number | null }>>`
      SELECT organization_id, sum(cost_usd) AS usd
        FROM ai_requests
       WHERE created_at >= ${desde} AND created_at < ${hasta}
       GROUP BY organization_id`,
  ]);
  return {
    conteos: conteos.map((c) => ({ organizationId: c.organization_id, inbound: c.inbound, botReplied: c.bot_replied, humanReplied: c.human_replied, sendFailed: c.send_failed })),
    medianas: new Map(medianas.filter((m) => m.p50 !== null).map((m) => [m.organization_id, Number(m.p50)])),
    costos: new Map(costos.map((c) => [c.organization_id, Number(c.usd ?? 0)])),
  };
}

/** Guarda las filas de una hora. Upsert: recalcular pisa los números, no duplica. */
async function guardarHora(admin: Admin, hora: Date, orgs: FilaDeOrg[], plataforma: FilaDePlataforma): Promise<void> {
  const ahora = new Date();
  for (let i = 0; i < orgs.length; i += 500) {
    const lote = orgs.slice(i, i + 500);
    await admin.$executeRaw`
      INSERT INTO ops_metrics_hourly (id, hour, organization_id, inbound, bot_replied, human_replied, p50_reply_ms, send_failed, ai_cost_usd, updated_at)
      VALUES ${Prisma.join(
        lote.map(
          (f) => Prisma.sql`(gen_random_uuid()::text, ${hora}, ${f.organizationId}, ${f.inbound}, ${f.botReplied}, ${f.humanReplied}, ${f.p50ReplyMs}::int, ${f.sendFailed}, ${f.aiCostUsd}::numeric, ${ahora})`,
        ),
      )}
      ON CONFLICT (hour, organization_id) DO UPDATE SET
        inbound = EXCLUDED.inbound, bot_replied = EXCLUDED.bot_replied, human_replied = EXCLUDED.human_replied,
        p50_reply_ms = EXCLUDED.p50_reply_ms, send_failed = EXCLUDED.send_failed, ai_cost_usd = EXCLUDED.ai_cost_usd,
        updated_at = EXCLUDED.updated_at`;
  }
  const p = plataforma;
  await admin.$executeRaw`
    INSERT INTO ops_metrics_hourly (id, hour, organization_id, inbound, bot_replied, human_replied, p50_reply_ms, send_failed, api_5xx, jobs_failed, ai_cost_usd, updated_at)
    VALUES (gen_random_uuid()::text, ${hora}, NULL, ${p.inbound}, ${p.botReplied}, ${p.humanReplied}, ${p.p50ReplyMs}::int, ${p.sendFailed}, ${p.api5xx}, ${p.jobsFailed}, ${p.aiCostUsd}::numeric, ${ahora})
    ON CONFLICT (hour) WHERE organization_id IS NULL DO UPDATE SET
      inbound = EXCLUDED.inbound, bot_replied = EXCLUDED.bot_replied, human_replied = EXCLUDED.human_replied,
      p50_reply_ms = EXCLUDED.p50_reply_ms, send_failed = EXCLUDED.send_failed, api_5xx = EXCLUDED.api_5xx,
      jobs_failed = EXCLUDED.jobs_failed, ai_cost_usd = EXCLUDED.ai_cost_usd, updated_at = EXCLUDED.updated_at`;
}

export interface ResumenConsolidacion {
  horas: string[];
  orgs: number;
  inbound: number;
  ms: number;
}

/** Consolida una hora: lee, combina y guarda. Devuelve cuántas orgs y entrantes quedaron. */
export async function consolidarHora(redis: Pick<IORedis, "get" | "hvals">, hora: Date, admin: Admin = getAdminPrisma()) {
  const hasta = new Date(hora.getTime() + HORA_MS);
  const [leido, contadores] = await Promise.all([leerHora(admin, hora, hasta), leerContadores(redis, hora)]);
  const { orgs, plataforma } = combinarFilas(leido.conteos, leido.medianas, leido.costos, contadores);
  await guardarHora(admin, hora, orgs, plataforma);
  return { orgs: orgs.length, inbound: plataforma.inbound };
}

/**
 * Una pasada: la hora anterior y la en curso. Un cerrojo en Redis evita que dos réplicas (o una
 * pasada lenta y la siguiente) consoliden a la vez; no cambia el resultado, ahorra trabajo.
 */
export async function runOpsMetrics(redis: IORedis, ahora = new Date()): Promise<ResumenConsolidacion | null> {
  const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 240, "NX").catch(() => "OK");
  if (tomado === null) return null;
  const t0 = Date.now();
  try {
    let orgs = 0;
    let inbound = 0;
    const horas = horasAConsolidar(ahora);
    for (const h of horas) {
      const r = await consolidarHora(redis, h);
      orgs = r.orgs;
      inbound = r.inbound; // los de la hora en curso (la última del arreglo)
    }
    const resumen: ResumenConsolidacion = { horas: horas.map((h) => h.toISOString()), orgs, inbound, ms: Date.now() - t0 };
    await redis.set(ULTIMA_KEY, JSON.stringify({ ts: Date.now(), ...resumen }), "EX", 86_400).catch(() => undefined);
    return resumen;
  } finally {
    await redis.del(LOCK_KEY).catch(() => undefined);
  }
}

export function startOpsMetrics(redis: IORedis): () => void {
  const correr = () => void runOpsMetrics(redis).catch((e) => console.error("ops-metrics:", (e as Error).message));
  const cada = setInterval(correr, CADA_MS);
  cada.unref?.();
  const primera = setTimeout(correr, 60_000);
  primera.unref?.();
  return () => {
    clearInterval(cada);
    clearTimeout(primera);
  };
}
