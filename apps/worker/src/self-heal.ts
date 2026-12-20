import { Queue } from "bullmq";
import type IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import {
  RailwayCliente,
  autofixEncendido,
  cabezaDeMain,
  correrAutocorreccion,
  depsDeRegistro,
  estaAtrasado,
  getAdminPrisma,
  raiseException,
  type DepsDelMotor,
  type ReglaDeAutocorreccion,
  type ResumenDelMotor,
} from "@conversia/database";
import { AI_DEGRADED_PROVIDERS, QUEUE_NAMES, aiDegradedRedisKey } from "@conversia/types";
import { enqueueDebouncedAgentTurn } from "./agent-turn-queue";
import { opsAlert } from "./ops-alert";

/**
 * VIGILANTE V4 (ADR-26) — AUTOCORRECCIÓN DEL WORKER, sobre el motor de `@conversia/database`
 * (`autocorreccion.ts`). La lista blanca de la tabla del documento (§2), menos «worker sin latido»,
 * que corre en la API: un worker caído no puede reiniciarse a sí mismo.
 *
 *   regla                 detecta                                         hace                                   tope
 *   servicio_atrasado     api/worker/web corren un commit atrás de main   despliega el último commit (Railway)   1 por servicio por hora
 *   job_transitorio       jobs fallidos por timeout/429/502/503/…         los reintenta una vez                  50 por hora
 *   turno_sin_responder   conversación sin respuesta tras un error de IA  re-encola el turno una vez             20 por hora
 *   token_caido           canal de WhatsApp o Instagram con token caído   excepción + aviso al dueño (flujo existente)  1 por canal por hora
 *   ia_degradada          el router de IA degradado hace > 30 min         alerta crítica (la llave es a mano)    1 por hora
 *   cola_atascada         una cola con > N esperando durante 10 min       alerta crítica (escalar es un costo)   1 por hora
 *
 * Corre cada minuto. Con `VIGILANTE_AUTOFIX` distinto de "true", todo queda EN SECO (registra lo que
 * haría): así entra a producción las primeras 48 h. Sin `RAILWAY_TOKEN` la regla de servicios no puede
 * mirar Railway y no corre (el humo diario sigue vigilándolo).
 */
const HORA_MS = 3_600_000;
const LOCK_KEY = "conversia:selfheal:lock";
export const ULTIMA_KEY = "conversia:selfheal:ultima";

/** Errores que se arreglan solos al reintentar. */
export const TRANSITORIO = /\btime[d]?\s?out\b|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|\b429\b|too many requests|\b50[23]\b|bad gateway|service unavailable|overloaded/i;
/**
 * Para la cola de ENVÍO, sin los timeouts: un timeout no dice si Meta entregó el mensaje, y
 * reintentarlo podría mandarle el mismo mensaje dos veces a un cliente. Un 429/502/503 es un rechazo
 * explícito: no salió.
 */
export const TRANSITORIO_SIN_TIMEOUT = /\b429\b|too many requests|\b50[23]\b|bad gateway|service unavailable|overloaded/i;

/** La marca de «ya se reintentó una vez»: cola, id y cuándo se creó el job. PURA. */
export function marcaDeReintento(cola: string, id: string, creado: number | undefined): string {
  return `conversia:selfheal:reintentado:${cola}:${id}:${creado ?? 0}`;
}

/**
 * Hasta cuánto después del fallo se reintenta un job (20-dic-2026, hallado EN SECO en producción).
 * El conjunto de fallidos de BullMQ guarda fallos de hace meses: un turno del agente de octubre
 * reintentado hoy le manda al cliente la respuesta a un mensaje de hace dos meses. Pasada esta
 * ventana, el fallo es para una persona.
 */
export const VENTANA_DE_REINTENTO_MS = 30 * 60_000;

/** ¿Este job fallido se reintenta? PURA. Espera 2 min desde el fallo (el backoff), no más de 30 min, y una sola vez. */
export function esReintentable(cola: string, job: { failedReason?: string | null; finishedOn?: number | null }, ahora: number): boolean {
  if (!job.failedReason || !job.finishedOn) return false;
  if (ahora - job.finishedOn < 2 * 60_000) return false;
  if (ahora - job.finishedOn > VENTANA_DE_REINTENTO_MS) return false;
  return (cola === QUEUE_NAMES.outbound ? TRANSITORIO_SIN_TIMEOUT : TRANSITORIO).test(job.failedReason);
}

const numero = (v: string | undefined, porDefecto: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : porDefecto;
};

export interface ConfigDeAutocorreccion {
  autofix: boolean;
  railwayToken: string;
  railwayApi: string;
  githubApi: string;
  repo: string;
  servicios: string[];
  colaMax: number;
  topeReintentos: number;
  topeTurnos: number;
  colasReintentables: string[];
}

export function configDeAutocorreccion(env: Record<string, string | undefined>): ConfigDeAutocorreccion {
  return {
    autofix: autofixEncendido(env.VIGILANTE_AUTOFIX),
    railwayToken: env.RAILWAY_TOKEN ?? "",
    railwayApi: env.VIGILANTE_RAILWAY_API || "https://backboard.railway.com/graphql/v2",
    githubApi: env.VIGILANTE_GITHUB_API || "https://api.github.com",
    repo: env.VIGILANTE_GITHUB_REPO || "javierjham-design/conversia",
    servicios: (env.VIGILANTE_SERVICIOS || "api,worker,web").split(",").map((s) => s.trim()).filter(Boolean),
    colaMax: numero(env.VIGILANTE_COLA_MAX, 500),
    topeReintentos: numero(env.VIGILANTE_TOPE_REINTENTOS, 50),
    topeTurnos: numero(env.VIGILANTE_TOPE_TURNOS, 20),
    colasReintentables: (env.VIGILANTE_COLAS_REINTENTABLES || [QUEUE_NAMES.inbound, QUEUE_NAMES.outbound, QUEUE_NAMES.agentTurn, QUEUE_NAMES.events, QUEUE_NAMES.notifications, QUEUE_NAMES.webhooks, QUEUE_NAMES.capi, QUEUE_NAMES.emails, QUEUE_NAMES.sync].join(","))
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

const colas = new Map<string, Queue>();
function cola(redis: IORedis, nombre: string): Queue {
  let q = colas.get(nombre);
  if (!q) {
    q = new Queue(nombre, { connection: redis });
    colas.set(nombre, q);
  }
  return q;
}

/** Las reglas del worker, con sus dependencias reales. */
export function reglasDelWorker(redis: IORedis, cfg: ConfigDeAutocorreccion): ReglaDeAutocorreccion[] {
  const admin = getAdminPrisma();
  const railway = cfg.railwayToken ? new RailwayCliente(cfg.railwayToken, cfg.railwayApi) : null;
  const servicioDe = new Map<string, { serviceId: string; environmentId: string; projectId: string; sha: string }>();

  const servicioAtrasado: ReglaDeAutocorreccion = {
    id: "servicio_atrasado",
    tipo: "accion",
    tope: { max: 1, ventanaMs: HORA_MS, porTarget: true },
    verificarTrasMs: 20 * 60_000, // un despliegue tarda ~10 min
    puedeActuar: () => !!railway,
    async detectar() {
      if (!railway) return [];
      const ctx = await railway.contexto();
      const [servicios, cabeza] = await Promise.all([railway.servicios(ctx.projectId), cabezaDeMain(cfg.repo, { api: cfg.githubApi, token: getEnv().GITHUB_TOKEN })]);
      const out = [];
      for (const s of servicios.filter((x) => cfg.servicios.includes(x.name))) {
        const ds = await railway.despliegues({ projectId: ctx.projectId, serviceId: s.id, environmentId: ctx.environmentId });
        const e = estaAtrasado(ds, cabeza, Date.now());
        if (e.atrasado) {
          servicioDe.set(s.name, { serviceId: s.id, environmentId: ctx.environmentId, projectId: ctx.projectId, sha: cabeza.sha });
          out.push({ target: `servicio/${s.name}`, reason: `${s.name} ${e.motivo}` });
        }
      }
      return out;
    },
    describir: (h) => `desplegar en ${h.target.split("/")[1]} el último commit de main (${servicioDe.get(h.target.split("/")[1])?.sha.slice(0, 8) ?? "?"})`,
    async actuar(h) {
      const s = servicioDe.get(h.target.split("/")[1]);
      if (!s || !railway) return { ok: false, detalle: "sin datos del servicio" };
      const id = await railway.desplegarCommit(s.serviceId, s.environmentId, s.sha);
      return { ok: true, detalle: `Despliegue ${id} de ${s.sha.slice(0, 8)}` };
    },
    async resuelto(target) {
      // Se vuelve a mirar desde cero (no de lo recordado al detectar): el redespliegue del propio worker
      // lo reinicia, y lo que tenía en memoria se pierde justo antes de verificar.
      if (!railway) return false;
      const ctx = await railway.contexto();
      const s = (await railway.servicios(ctx.projectId)).find((x) => x.name === target.split("/")[1]);
      if (!s) return false;
      const [ds, cabeza] = await Promise.all([railway.despliegues({ projectId: ctx.projectId, serviceId: s.id, environmentId: ctx.environmentId }), cabezaDeMain(cfg.repo, { api: cfg.githubApi, token: getEnv().GITHUB_TOKEN })]);
      return !estaAtrasado(ds, cabeza, Date.now()).atrasado;
    },
  };

  const jobTransitorio: ReglaDeAutocorreccion = {
    id: "job_transitorio",
    tipo: "accion",
    tope: { max: cfg.topeReintentos, ventanaMs: HORA_MS, porTarget: false },
    verificarTrasMs: 5 * 60_000,
    async detectar() {
      const ahora = Date.now();
      const out = [];
      // Lo ya anotado hoy (también EN SECO, que no pone la marca de Redis): sin esto, en seco el mismo
      // job se anotaba cada minuto y se comía el tope de la hora con repeticiones.
      const yaAnotados = new Set(
        (await admin.opsAction.findMany({ where: { rule: "job_transitorio", startedAt: { gte: new Date(ahora - 24 * HORA_MS) } }, select: { target: true } })).map((f) => f.target),
      );
      for (const nombre of cfg.colasReintentables) {
        const fallidos = await cola(redis, nombre).getFailed(0, 499);
        for (const j of fallidos) {
          if (!j?.id || !esReintentable(nombre, j, ahora)) continue;
          // Una sola vez por job: si ya se reintentó y volvió a fallar, es para una persona. La marca
          // lleva también cuándo se creó el job: un id que se repite (una cola vaciada vuelve a numerar
          // desde 1, o un jobId propio que se reusa otro día) es OTRO job.
          if (await redis.exists(marcaDeReintento(nombre, j.id, j.timestamp))) continue;
          const target = `${nombre}/${j.id}/${j.timestamp}`;
          if (yaAnotados.has(target)) continue;
          out.push({ target, reason: `falló con «${String(j.failedReason).slice(0, 120)}»` });
        }
      }
      return out;
    },
    describir: (h) => `reintentar el job ${h.target}`,
    async actuar(h) {
      const [nombre, id, creado] = h.target.split("/");
      const job = await cola(redis, nombre).getJob(id);
      if (!job) return { ok: false, detalle: "el job ya no existe" };
      await redis.set(marcaDeReintento(nombre, id, Number(creado)), "1", "EX", 7 * 86_400);
      await job.retry("failed");
      return { ok: true, detalle: `reintentado ${nombre}/${id}` };
    },
    async resuelto(target) {
      const [nombre, id] = target.split("/");
      const job = await cola(redis, nombre).getJob(id);
      // Un job completado se borra (removeOnComplete): que ya no esté también es «salió bien».
      return !job || (await job.getState()) !== "failed";
    },
  };

  const turnoSinResponder: ReglaDeAutocorreccion = {
    id: "turno_sin_responder",
    tipo: "accion",
    tope: { max: cfg.topeTurnos, ventanaMs: HORA_MS, porTarget: false },
    verificarTrasMs: 5 * 60_000,
    async detectar() {
      // Conversaciones cuyo ÚLTIMO mensaje es del cliente, de hace 3 a 30 min, con la IA encendida y
      // sin persona asignada, donde la IA FALLÓ después de ese mensaje (un error del proveedor que no
      // se reintentó). Una sola vez por conversación al día.
      const filas = await admin.$queryRaw<Array<{ id: string; organization_id: string }>>`
        SELECT c.id, c.organization_id
          FROM conversations c
          JOIN organizations o ON o.id = c.organization_id
          JOIN LATERAL (
            SELECT m.direction, m.created_at FROM messages m
             WHERE m.conversation_id = c.id AND m.organization_id = c.organization_id AND m.visibility = 'PUBLIC'
             ORDER BY m.created_at DESC LIMIT 1
          ) ult ON true
         WHERE c.status = 'OPEN' AND c.ai_enabled AND c.assigned_user_id IS NULL AND c.assigned_team_id IS NULL
           AND c.last_message_at >= now() - interval '30 minutes' AND c.last_message_at < now() - interval '3 minutes'
           AND ult.direction = 'INBOUND'
           AND o.deleted_at IS NULL AND coalesce(o.settings->>'aiKillSwitch', '') <> 'true'
           AND EXISTS (SELECT 1 FROM ai_requests a WHERE a.conversation_id = c.id AND a.organization_id = c.organization_id AND a.status = 'error' AND a.created_at >= ult.created_at)
           AND NOT EXISTS (SELECT 1 FROM ops_actions x WHERE x.rule = 'turno_sin_responder' AND x.target = 'conversacion/' || c.organization_id || '/' || c.id AND x.started_at > now() - interval '24 hours')
         LIMIT 50`;
      return filas.map((f) => ({ target: `conversacion/${f.organization_id}/${f.id}`, reason: "el cliente escribió, la IA falló y nadie respondió" }));
    },
    describir: (h) => `re-encolar el turno del agente en ${h.target}`,
    async actuar(h) {
      const [, organizationId, conversationId] = h.target.split("/");
      await enqueueDebouncedAgentTurn({ organizationId, conversationId });
      return { ok: true, detalle: `turno re-encolado (${conversationId})` };
    },
    async resuelto(target) {
      const [, organizationId, conversationId] = target.split("/");
      const ultimo = await admin.message.findFirst({ where: { organizationId, conversationId, visibility: "PUBLIC" }, orderBy: { createdAt: "desc" }, select: { direction: true } });
      return ultimo?.direction === "OUTBOUND";
    },
  };

  const tokenCaido: ReglaDeAutocorreccion = {
    id: "token_caido",
    tipo: "accion",
    tope: { max: 1, ventanaMs: HORA_MS, porTarget: true },
    async detectar() {
      const [whatsapp, meta] = await Promise.all([
        admin.channelConnection.findMany({ where: { status: "error", type: "WHATSAPP_CLOUD" as never }, select: { id: true, organizationId: true } }),
        admin.metaCrmConnection.findMany({ where: { status: "ERROR" }, select: { organizationId: true } }),
      ]);
      return [
        ...whatsapp.map((c) => ({ target: `whatsapp/${c.organizationId}/${c.id}`, reason: "el canal de WhatsApp tiene el token caído" })),
        ...meta.map((c) => ({ target: `meta/${c.organizationId}`, reason: "Instagram y Messenger tienen el token caído" })),
      ];
    },
    describir: (h) => `recordarle al dueño que reconecte (${h.target.split("/")[0]}) y dejar la excepción abierta`,
    async actuar(h) {
      const [tipo, organizationId, canal] = h.target.split("/");
      if (tipo === "whatsapp") {
        await raiseException(admin, { organizationId, type: "token_invalido", severity: "critical", title: "Token de WhatsApp inválido", detail: "El canal sigue con el token caído: el dueño tiene que reautorizar WhatsApp en Canales.", dedupeKey: canal });
        const { enqueueIntegrationAlert } = await import("./mailer.js");
        await enqueueIntegrationAlert(organizationId, "⚠ WhatsApp sigue esperando que lo reautorices", "<p>El token del canal de WhatsApp sigue vencido o revocado: los mensajes salientes no están saliendo.</p><p>Entra a <b>Canales</b> y pulsa <b>Reautorizar con Meta</b>.</p>");
      } else {
        await raiseException(admin, { organizationId, type: "meta_crm_token_invalido", severity: "warning", title: "Instagram y Messenger desconectados: Meta rechazó el token", detail: "Siguen desconectados: el cliente tiene que reconectar desde Canales.", dedupeKey: organizationId });
        const { enqueueNotification } = await import("./notifications/queue.js");
        await enqueueNotification({ eventKey: "meta.disconnected", organizationId, data: {} });
      }
      return { ok: true, detalle: `aviso de reconexión enviado (${tipo})` };
    },
  };

  const iaDegradada: ReglaDeAutocorreccion = {
    id: "ia_degradada",
    tipo: "alerta",
    tope: { max: 1, ventanaMs: HORA_MS, porTarget: true },
    async detectar() {
      const out = [];
      for (const p of AI_DEGRADED_PROVIDERS) {
        const raw = await redis.get(aiDegradedRedisKey(p));
        if (!raw) continue;
        const since = Number((JSON.parse(raw) as { since?: number }).since ?? 0);
        if (since && Date.now() - since > 30 * 60_000) out.push({ target: `ia/${p}`, reason: `el proveedor ${p} responde degradado hace ${Math.round((Date.now() - since) / 60_000)} min` });
      }
      return out;
    },
    describir: (h) => `avisar que ${h.target} sigue degradado`,
    async actuar(h) {
      await opsAlert({ summary: `IA degradada hace más de 30 min (${h.target.split("/")[1]})`, description: `${h.reason}. El bot responde con el modelo de respaldo: hay que reponer la llave del proveedor en Railway (api y worker).`, severity: "critical" }, { connection: redis as never, dedupeKey: `selfheal:${h.target}` });
      return { ok: true, detalle: "alerta crítica enviada" };
    },
  };

  const colaAtascada: ReglaDeAutocorreccion = {
    id: "cola_atascada",
    tipo: "alerta",
    tope: { max: 1, ventanaMs: HORA_MS, porTarget: true },
    async detectar() {
      const out = [];
      for (const nombre of [QUEUE_NAMES.inbound, QUEUE_NAMES.outbound, QUEUE_NAMES.agentTurn, QUEUE_NAMES.events]) {
        const c = await cola(redis, nombre).getJobCounts("waiting", "delayed");
        const esperando = (c.waiting ?? 0) + (c.delayed ?? 0);
        const clave = `conversia:selfheal:cola:${nombre}`;
        if (esperando <= cfg.colaMax) {
          await redis.del(clave);
          continue;
        }
        await redis.set(clave, String(Date.now()), "EX", 6 * 3600, "NX");
        const desde = Number(await redis.get(clave)) || Date.now();
        if (Date.now() - desde >= 10 * 60_000) out.push({ target: `cola/${nombre}`, reason: `${esperando} esperando hace ${Math.round((Date.now() - desde) / 60_000)} min (umbral ${cfg.colaMax})` });
      }
      return out;
    },
    describir: (h) => `avisar que ${h.target} está atascada`,
    async actuar(h) {
      await opsAlert({ summary: `Cola atascada: ${h.target.split("/")[1]}`, description: `${h.reason}. No se escala sola: sumar réplicas del worker es una decisión de costo.`, severity: "critical" }, { connection: redis as never, dedupeKey: `selfheal:${h.target}` });
      return { ok: true, detalle: "alerta crítica enviada" };
    },
  };

  return [servicioAtrasado, jobTransitorio, turnoSinResponder, tokenCaido, iaDegradada, colaAtascada];
}

/** El registro en `ops_actions` (cliente admin: es de la plataforma) con el canal de alerta del worker. */
export function depsDelMotor(redis: IORedis): DepsDelMotor {
  return depsDeRegistro(getAdminPrisma() as never, (a) => opsAlert({ summary: a.summary, description: a.description, severity: a.severity }, { connection: redis as never, dedupeKey: a.dedupeKey }));
}

/** Una pasada. El cerrojo evita dos pasadas a la vez entre réplicas del worker. */
export async function runSelfHeal(redis: IORedis): Promise<(ResumenDelMotor & { autofix: boolean }) | null> {
  const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 55, "NX").catch(() => "OK");
  if (tomado === null) return null;
  try {
    const cfg = configDeAutocorreccion(process.env);
    const r = await correrAutocorreccion(reglasDelWorker(redis, cfg), depsDelMotor(redis), { autofix: cfg.autofix });
    await redis.set(ULTIMA_KEY, JSON.stringify({ ts: Date.now(), autofix: cfg.autofix, railway: !!cfg.railwayToken, ...r }), "EX", 7 * 86_400).catch(() => undefined);
    if (r.hechas || r.fallidas || r.escaladas || r.enSeco) console.log(`🩹 autocorrección${cfg.autofix ? "" : " (en seco)"}: ${r.hechas} hechas · ${r.enSeco} en seco · ${r.fallidas} fallidas · ${r.escaladas} escaladas`);
    return { ...r, autofix: cfg.autofix };
  } finally {
    await redis.del(LOCK_KEY).catch(() => undefined);
  }
}

export function startSelfHeal(redis: IORedis): () => void {
  const correr = () => void runSelfHeal(redis).catch((e) => console.error("autocorrección:", (e as Error).message));
  const cada = setInterval(correr, 60_000);
  cada.unref?.();
  const primera = setTimeout(correr, 90_000);
  primera.unref?.();
  return () => {
    clearInterval(cada);
    clearTimeout(primera);
  };
}
