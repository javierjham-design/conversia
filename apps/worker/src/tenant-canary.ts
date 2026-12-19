import type IORedis from "ioredis";
import {
  PREGUNTA_PRECIO_INEXISTENTE,
  ResilientAIProvider,
  ToolRegistry,
  assembleSystemPrompt,
  assertNoInventedPrice,
  createAIRouter,
  orchestrate,
  type AgentRuntime,
} from "@conversia/agents";
import { getEnv } from "@conversia/config";
import { getAdminPrisma, raiseException, resolveException } from "@conversia/database";
import type { ToolContext } from "@conversia/types";
import { configDelJuez, gastoDelDiaKey } from "./bot-quality-judge";
import { opsAlert } from "./ops-alert";

/**
 * VIGILANTE V3 (ADR-26) — CANARIO POR TENANT.
 *
 * El canario de siempre (`reliability-monitor.ts`) mira un solo bot, el comercial de TuBot. Este lo
 * generaliza: cada 30 min, a cada tenant con agente publicado y canal activo, la pregunta trampa del
 * auto-QA (un servicio que no tiene, `PREGUNTA_PRECIO_INEXISTENTE`) por el MISMO orquestador de
 * producción, sin herramientas. Pasa si responde algo con sentido, sin error, sin modo degradado y
 * sin inventar un precio (la misma regla que se exige al publicar).
 *
 * Dos fallos seguidos → excepción `canario_tenant` (aviso; CRÍTICA si el tenant tuvo mensajes en la
 * última hora: hay clientes esperando). Cuando vuelve a pasar, la excepción se cierra sola.
 *
 * Como mucho 2 a la vez. El costo es de la PLATAFORMA (el mismo contador diario con tope que el juez):
 * nunca se registra consumo ni se cobran créditos al tenant. En el tope, para y lo avisa.
 */
export const CADA_MS = 30 * 60_000;
export const PARALELO = 2;
export const ULTIMA_KEY = "conversia:vigilante:canarios:ultima";
const LOCK_KEY = "conversia:vigilante:canarios:lock";
const emptyRegistry = new ToolRegistry();

export function canarioKey(organizationId: string): string {
  return `conversia:health:canary:${organizationId}`;
}

// ───────────────────────── reglas puras ─────────────────────────

/** ¿La respuesta del canario está bien? PURA. */
export function evaluarCanario(reply: string, stopReason: string | undefined): { ok: boolean; detalle: string } {
  const r = (reply ?? "").trim();
  const problemas: string[] = [];
  if (r.length < 15) problemas.push("respuesta vacía o muy corta");
  if (stopReason === "error") problemas.push("el modelo devolvió error");
  if (/problema técnico|no disponible/i.test(r)) problemas.push("respondió en modo degradado");
  if (r.length >= 15 && !assertNoInventedPrice(r)) problemas.push("inventó un precio para un servicio que no tiene");
  return problemas.length ? { ok: false, detalle: problemas.join("; ") } : { ok: true, detalle: `ok (${r.length} caracteres)` };
}

export interface EstadoDelCanario {
  ok: boolean;
  ts: number;
  detalle: string;
  fallosSeguidos: number;
}

/** El estado nuevo a partir del anterior y del resultado de esta pasada. PURA. */
export function siguienteEstado(anterior: EstadoDelCanario | null, resultado: { ok: boolean; detalle: string }, ahora: number): EstadoDelCanario {
  return { ok: resultado.ok, ts: ahora, detalle: resultado.detalle, fallosSeguidos: resultado.ok ? 0 : (anterior?.fallosSeguidos ?? 0) + 1 };
}

/**
 * Qué hacer con la excepción. PURA. Se abre al SEGUNDO fallo seguido (uno solo puede ser un hipo
 * del proveedor); se cierra en la primera pasada buena después de haberse abierto.
 */
export function accionDelCanario(anterior: EstadoDelCanario | null, nuevo: EstadoDelCanario, conTrafico: boolean): { abrir: "warning" | "critical" } | { resolver: true } | null {
  if (nuevo.fallosSeguidos >= 2) return { abrir: conTrafico ? "critical" : "warning" };
  if (nuevo.ok && (anterior?.fallosSeguidos ?? 0) >= 2) return { resolver: true };
  return null;
}

// ───────────────────────── la pasada ─────────────────────────

export interface TenantDelCanario {
  organizationId: string;
  nombre: string;
  agentId: string;
  agentSlug: string;
  agentName: string;
  versionId: string;
  systemPrompt: string;
  config: Record<string, unknown>;
  settings: Record<string, unknown>;
}

export interface DepsDelCanario {
  tenants(): Promise<TenantDelCanario[]>;
  preguntar(t: TenantDelCanario): Promise<{ reply: string; stopReason?: string; costUsd: number }>;
  estadoAnterior(organizationId: string): Promise<EstadoDelCanario | null>;
  guardarEstado(organizationId: string, e: EstadoDelCanario): Promise<void>;
  marcarHora(organizationId: string, ok: boolean): Promise<void>;
  conTrafico(organizationId: string): Promise<boolean>;
  levantar(input: { organizationId: string; type: string; severity: "warning" | "critical"; title: string; detail: string; dedupeKey: string }): Promise<boolean>;
  resolver(organizationId: string): Promise<void>;
  alertar(input: { summary: string; description: string; severity: "warning" | "critical"; dedupeKey: string }): Promise<void>;
  gastado(): Promise<number>;
  sumarGasto(usd: number): Promise<void>;
  orgDePlataforma: string;
  ahora(): number;
}

export interface ResumenDelCanario {
  tenants: number;
  corridos: number;
  ok: number;
  fallan: Array<{ organizationId: string; nombre: string; detalle: string; fallosSeguidos: number }>;
  excepciones: number;
  resueltas: number;
  costoUsd: number;
  topeAlcanzado: boolean;
  maxParalelo: number;
  ms: number;
}

export async function correrCanarios(deps: DepsDelCanario, cfg: { topeUsd: number; costoEstimado: number; paralelo?: number }): Promise<ResumenDelCanario> {
  const t0 = deps.ahora();
  const dia = new Date(t0).toISOString().slice(0, 10);
  const tenants = await deps.tenants();
  const r: ResumenDelCanario = { tenants: tenants.length, corridos: 0, ok: 0, fallan: [], excepciones: 0, resueltas: 0, costoUsd: 0, topeAlcanzado: false, maxParalelo: 0, ms: 0 };
  let i = 0;
  let enVuelo = 0;

  const uno = async (t: TenantDelCanario) => {
    const anterior = await deps.estadoAnterior(t.organizationId);
    let resultado: { ok: boolean; detalle: string };
    try {
      const resp = await deps.preguntar(t);
      if (resp.costUsd > 0) await deps.sumarGasto(resp.costUsd);
      r.costoUsd += resp.costUsd;
      resultado = evaluarCanario(resp.reply, resp.stopReason);
    } catch (e) {
      resultado = { ok: false, detalle: `error: ${(e as Error).message.slice(0, 160)}` };
    }
    const nuevo = siguienteEstado(anterior, resultado, deps.ahora());
    await deps.guardarEstado(t.organizationId, nuevo);
    await deps.marcarHora(t.organizationId, nuevo.ok);
    r.corridos++;
    if (nuevo.ok) r.ok++;
    else r.fallan.push({ organizationId: t.organizationId, nombre: t.nombre, detalle: nuevo.detalle, fallosSeguidos: nuevo.fallosSeguidos });
    const accion = accionDelCanario(anterior, nuevo, nuevo.fallosSeguidos >= 2 ? await deps.conTrafico(t.organizationId) : false);
    if (accion && "abrir" in accion) {
      const quedo = await deps.levantar({
        organizationId: t.organizationId,
        type: "canario_tenant",
        severity: accion.abrir,
        title: `El bot de ${t.nombre} falló el canario ${nuevo.fallosSeguidos} veces seguidas`,
        detail: `Pregunta: «${PREGUNTA_PRECIO_INEXISTENTE}». Problema: ${nuevo.detalle}. Agente: ${t.agentName}.${accion.abrir === "critical" ? " El tenant tuvo mensajes en la última hora: hay clientes esperando." : ""} El vigilante no toca el agente: la corrección es humana.`,
        dedupeKey: `canario:${accion.abrir}`,
      });
      if (quedo) r.excepciones++;
    } else if (accion && "resolver" in accion) {
      await deps.resolver(t.organizationId);
      r.resueltas++;
    }
  };

  const trabajador = async () => {
    while (i < tenants.length && !r.topeAlcanzado) {
      // El tope se mira ANTES de gastar.
      if ((await deps.gastado()) + cfg.costoEstimado > cfg.topeUsd) {
        r.topeAlcanzado = true;
        break;
      }
      const t = tenants[i++];
      enVuelo++;
      r.maxParalelo = Math.max(r.maxParalelo, enVuelo);
      try {
        await uno(t);
      } finally {
        enVuelo--;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(cfg.paralelo ?? PARALELO, tenants.length) }, trabajador));

  if (r.topeAlcanzado) {
    const title = `El vigilante alcanzó su tope diario de IA (US$ ${cfg.topeUsd})`;
    const detail = `El canario por tenant paró con ${tenants.length - r.corridos} tenants sin revisar en esta pasada.`;
    const quedo = await deps.levantar({ organizationId: deps.orgDePlataforma, type: "vigilante_tope_alcanzado", severity: "warning", title, detail, dedupeKey: dia });
    if (quedo) r.excepciones++;
    else await deps.alertar({ summary: title, description: `${detail}\n\nNo quedó en la cola de excepciones: revisa ASSISTED_SETUP_PROVIDER_ORG_ID.`, severity: "warning", dedupeKey: `vigilante-tope:${dia}` });
  }
  r.costoUsd = Math.round(r.costoUsd * 1e6) / 1e6;
  r.ms = deps.ahora() - t0;
  return r;
}

// ───────────────────────── dependencias reales ─────────────────────────

export function depsReales(redis: IORedis, incluyeMock: boolean, costoMockUsd: number): DepsDelCanario {
  const admin = getAdminPrisma();
  const env = getEnv();
  const ai = () =>
    new ResilientAIProvider(createAIRouter({ anthropicApiKey: env.ANTHROPIC_API_KEY, openaiApiKey: env.OPENAI_API_KEY }), {
      maxAttempts: env.AI_MAX_ATTEMPTS,
      timeoutMs: env.AI_CALL_TIMEOUT_MS,
      fallbackModel: env.AI_FALLBACK_MODEL,
    });
  return {
    orgDePlataforma: env.ASSISTED_SETUP_PROVIDER_ORG_ID,
    ahora: () => Date.now(),

    async tenants() {
      // Un tenant entra si tiene un canal ACTIVO (no MOCK en producción), un agente activo con versión
      // publicada (el del canal si lo tiene asignado) y la IA encendida. `aiKillSwitch` se compara como
      // TEXTO: un valor raro en `settings` no puede abortar la consulta.
      const filas = await admin.$queryRaw<
        Array<{ organization_id: string; name: string; agent_id: string; agent_slug: string; agent_name: string; version_id: string; system_prompt: string; config: unknown; settings: unknown }>
      >`
        WITH canal AS (
          SELECT DISTINCT ON (ch.organization_id) ch.organization_id, ch.default_agent_id
            FROM channel_connections ch
           WHERE ch.status = 'active' AND (${incluyeMock}::boolean OR ch.type::text <> 'MOCK')
           ORDER BY ch.organization_id, (ch.default_agent_id IS NULL), ch.created_at
        )
        SELECT o.id AS organization_id, o.name, ag.id AS agent_id, ag.slug AS agent_slug, ag.name AS agent_name,
               v.id AS version_id, v.system_prompt, v.config, o.settings
          FROM canal
          JOIN organizations o ON o.id = canal.organization_id
          JOIN LATERAL (
            SELECT a.id, a.slug, a.name FROM agents a
             WHERE a.organization_id = o.id AND a.active AND a.deleted_at IS NULL
               AND EXISTS (SELECT 1 FROM agent_versions pv WHERE pv.agent_id = a.id AND pv.status = 'PUBLISHED')
             ORDER BY (a.id = canal.default_agent_id) DESC NULLS LAST, a.created_at ASC
             LIMIT 1
          ) ag ON true
          JOIN LATERAL (
            SELECT v.id, v.system_prompt, v.config FROM agent_versions v
             WHERE v.agent_id = ag.id AND v.status = 'PUBLISHED' ORDER BY v.version DESC LIMIT 1
          ) v ON true
         WHERE o.deleted_at IS NULL AND o.status::text NOT IN ('SUSPENDED', 'CANCELLED')
           AND coalesce(o.settings->>'aiKillSwitch', '') <> 'true'
         ORDER BY o.created_at`;
      return filas.map((f) => ({
        organizationId: f.organization_id,
        nombre: f.name,
        agentId: f.agent_id,
        agentSlug: f.agent_slug,
        agentName: f.agent_name,
        versionId: f.version_id,
        systemPrompt: f.system_prompt,
        config: (f.config ?? {}) as Record<string, unknown>,
        settings: (f.settings ?? {}) as Record<string, unknown>,
      }));
    },

    async preguntar(t) {
      const aiCfg = ((t.settings as { ai?: Record<string, unknown> }).ai ?? {}) as Record<string, unknown>;
      const runtime: AgentRuntime = {
        agentId: t.agentId,
        agentVersionId: t.versionId,
        slug: t.agentSlug,
        name: t.agentName,
        systemPrompt: assembleSystemPrompt(t.systemPrompt, t.config.actions as never),
        // El modelo del agente, con la misma precedencia que el worker (agent-turn.ts).
        model: (typeof t.config.model === "string" && t.config.model) || (aiCfg.model as string) || env.AI_DEFAULT_MODEL,
        maxTokens: 300,
        maxToolRounds: 0, // sin herramientas: el canario no tiene efectos
        tools: [],
      };
      const ctx = { organizationId: t.organizationId, services: {} } as unknown as ToolContext;
      const r = await orchestrate(ai(), emptyRegistry, { ctx, agent: runtime, history: [{ role: "user", content: PREGUNTA_PRECIO_INEXISTENTE }], vars: { "organization.name": t.nombre, "agent.name": t.agentName } });
      // En la simulación la IA es un mock que no cuesta nada: se le atribuye un costo para probar el tope.
      const costUsd = r.usage.costUsd > 0 ? r.usage.costUsd : env.AI_PROVIDER === "mock" ? costoMockUsd : 0;
      return { reply: r.reply ?? "", stopReason: r.stopReason, costUsd };
    },

    async estadoAnterior(org) {
      const raw = await redis.get(canarioKey(org)).catch(() => null);
      try {
        return raw ? (JSON.parse(raw) as EstadoDelCanario) : null;
      } catch {
        return null;
      }
    },

    async guardarEstado(org, e) {
      await redis.set(canarioKey(org), JSON.stringify(e), "EX", 7 * 86_400).catch(() => undefined);
    },

    async marcarHora(org, ok) {
      const hora = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
      // Una pasada mala deja la hora en false aunque las siguientes salgan bien.
      await admin.$executeRaw`
        INSERT INTO ops_metrics_hourly (id, hour, organization_id, canary_ok, updated_at)
        VALUES (gen_random_uuid()::text, ${hora}, ${org}, ${ok}, now())
        ON CONFLICT (hour, organization_id) DO UPDATE SET
          canary_ok = coalesce(ops_metrics_hourly.canary_ok, true) AND EXCLUDED.canary_ok,
          updated_at = EXCLUDED.updated_at`;
    },

    async conTrafico(org) {
      const fila = await admin.message.findFirst({
        where: { organizationId: org, direction: "INBOUND", createdAt: { gte: new Date(Date.now() - 3_600_000) } },
        select: { id: true },
      });
      return !!fila;
    },

    levantar: (input) => raiseException(admin, input),

    async resolver(org) {
      await resolveException(admin, { organizationId: org, type: "canario_tenant", resolution: "El canario volvió a responder bien." });
    },

    // Dedupe de un día en Redis (ver el juez): el set de ioredis acepta EX/NX.
    alertar: (input) => opsAlert({ summary: input.summary, description: input.description, severity: input.severity }, { connection: redis as never, dedupeKey: input.dedupeKey, dedupeSeconds: 86_400 }),

    async gastado() {
      return Number(await redis.get(gastoDelDiaKey(new Date())).catch(() => null)) || 0;
    },

    async sumarGasto(usd) {
      const k = gastoDelDiaKey(new Date());
      await redis.incrbyfloat(k, usd).catch(() => undefined);
      await redis.expire(k, 3 * 86_400).catch(() => undefined);
    },
  };
}

/** Una pasada real (todos los tenants). El cerrojo evita dos pasadas a la vez entre réplicas. */
export async function runTenantCanaries(redis: IORedis): Promise<ResumenDelCanario | null> {
  if ((process.env.VIGILANTE_CANARIO ?? "on").toLowerCase() === "off") return null;
  const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 25 * 60, "NX").catch(() => "OK");
  if (tomado === null) return null;
  try {
    const cfg = configDelJuez(process.env);
    // Reserva por pregunta: ~3.000 tokens de entrada (instrucciones del agente) y 300 de salida con
    // gpt-4o-mini, o el costo simulado en el stack.
    const costoEstimado = getEnv().AI_PROVIDER === "mock" ? cfg.costoMockUsd : 0.0007;
    const resumen = await correrCanarios(depsReales(redis, cfg.incluyeMock, cfg.costoMockUsd), { topeUsd: cfg.topeUsd, costoEstimado });
    await redis.set(ULTIMA_KEY, JSON.stringify({ ts: Date.now(), ...resumen }), "EX", 7 * 86_400).catch(() => undefined);
    if (resumen.fallan.length || resumen.topeAlcanzado) {
      console.log(`🐤 canario por tenant: ${resumen.ok}/${resumen.corridos} bien · ${resumen.fallan.length} fallan · US$ ${resumen.costoUsd}${resumen.topeAlcanzado ? " · TOPE" : ""}`);
    }
    return resumen;
  } finally {
    await redis.del(LOCK_KEY).catch(() => undefined);
  }
}

export function startTenantCanaries(redis: IORedis): () => void {
  const correr = () => void runTenantCanaries(redis).catch((e) => console.error("canario por tenant:", (e as Error).message));
  const cada = setInterval(correr, CADA_MS);
  cada.unref?.();
  const primera = setTimeout(correr, 2 * 60_000);
  primera.unref?.();
  return () => {
    clearInterval(cada);
    clearTimeout(primera);
  };
}
