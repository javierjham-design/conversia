import type IORedis from "ioredis";
import {
  FLAGS_CRITICAS,
  PROMPT_DEL_JUEZ,
  ResilientAIProvider,
  armarPedidoAlJuez,
  computeCostUsd,
  createAIRouter,
  juezHeuristico,
  parsearVeredicto,
  type ContextoDelJuez,
  type QualityFlag,
  type Veredicto,
} from "@conversia/agents";
import { getEnv } from "@conversia/config";
import { getAdminPrisma, raiseException } from "@conversia/database";
import { vigilanteGastoKey } from "@conversia/types";
import { opsAlert } from "./ops-alert";

/**
 * VIGILANTE V2 (ADR-26) — EL JUEZ DE CALIDAD DEL BOT.
 *
 * Cada hora toma una muestra de las respuestas REALES de los bots desde la última pasada (hasta 30
 * repartidas entre los tenants con tráfico, ninguno más de 5, más TODAS las del bot vendedor, tope 60)
 * y se las pasa al juez con el contexto que el bot tenía: sus instrucciones, los últimos 6 turnos y
 * las herramientas que llamó. El juez devuelve banderas; la nota sale de las banderas.
 *
 * Tres reglas que no se negocian (ADR-26):
 *  1. NUNCA toca un agente. Si algo anda mal abre una excepción con el transcript y una sugerencia;
 *     la decisión es humana.
 *  2. NINGÚN costo va a un tenant. El juez no registra consumo ni créditos de nadie: su costo queda en
 *     `bot_quality_reviews.cost_usd` y en un contador diario de la plataforma con tope
 *     (`VIGILANTE_IA_TOPE_USD`, 3 por defecto). Al alcanzarlo, para y lo avisa.
 *  3. No abre excepciones hasta pasar la calibración (`VIGILANTE_JUEZ_MODO=registra` por defecto):
 *     un juez sin calibrar llenaría la cola de falsas alarmas.
 *
 * Excluye tenants con la IA pausada (`settings.aiKillSwitch`), organizaciones borradas y, en
 * producción, conversaciones de canales MOCK (son de prueba).
 */
export const ULTIMA_KEY = "conversia:vigilante:juez:ultima";
const LOCK_KEY = "conversia:vigilante:juez:lock";
export const MAX_MUESTRA = 30;
export const MAX_POR_TENANT = 5;
export const MAX_VENDEDOR = 60;
const HORA_MS = 3_600_000;

/** Contador diario (UTC) del gasto de IA del vigilante (`@conversia/types`, compartido con la API). */
export const gastoDelDiaKey = vigilanteGastoKey;

// ───────────────────────── configuración ─────────────────────────

export interface ConfigDelJuez {
  encendido: boolean;
  modo: "registra" | "excepciones";
  topeUsd: number;
  modelo: string;
  heuristico: boolean;
  vendedor: { org: string; agente: string } | null;
  incluyeMock: boolean;
  costoMockUsd: number;
}

const numero = (v: string | undefined, porDefecto: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : porDefecto;
};

/** Lee la configuración del entorno sin lanzar nunca: un valor raro cae al seguro. PURA sobre `env`. */
export function configDelJuez(env: Record<string, string | undefined>): ConfigDelJuez {
  const [org, agente] = (env.VIGILANTE_VENDEDOR ?? "").split("/").map((s) => s.trim());
  return {
    encendido: (env.VIGILANTE_JUEZ ?? "on").toLowerCase() !== "off",
    // Solo "excepciones" abre excepciones; cualquier otra cosa (o un typo) se queda registrando.
    modo: (env.VIGILANTE_JUEZ_MODO ?? "").toLowerCase() === "excepciones" ? "excepciones" : "registra",
    topeUsd: numero(env.VIGILANTE_IA_TOPE_USD, 3),
    modelo: env.VIGILANTE_JUEZ_MODELO || "claude-haiku-4-5",
    heuristico: env.VIGILANTE_JUEZ_PROVEEDOR === "heuristico" || (!env.VIGILANTE_JUEZ_PROVEEDOR && env.AI_PROVIDER === "mock"),
    vendedor: org && agente ? { org, agente } : null,
    incluyeMock: (env.VIGILANTE_JUEZ_INCLUYE_MOCK ?? "").toLowerCase() === "on",
    costoMockUsd: numero(env.VIGILANTE_JUEZ_MOCK_COSTO_USD, 0),
  };
}

// ───────────────────────── reglas puras ─────────────────────────

/** Desde dónde juzgar: desde la última pasada, sin mirar más de 2 h atrás (un worker caído no acumula). PURA. */
export function ventanaDelJuez(ultimaHasta: number | null, ahora: Date): { desde: Date; hasta: Date } {
  const minimo = ahora.getTime() - 2 * HORA_MS;
  // Sin pasada previa: la última hora. Con una pasada vieja (worker caído): hasta 2 h atrás, no más.
  const desde = ultimaHasta === null ? ahora.getTime() - HORA_MS : Math.max(ultimaHasta, minimo);
  return { desde: new Date(Math.min(desde, ahora.getTime())), hasta: ahora };
}

/** Costo que se reserva antes de cada juicio (pedido de ~4.500 tokens con 12.000 caracteres de instrucciones, respuesta de ~300). */
export function costoEstimado(modelo: string): number {
  return computeCostUsd(modelo, 4_500, 300) || 0.005;
}

export interface ExcepcionDelJuez {
  type: "bot_falla_critica" | "bot_respuesta_deficiente";
  severity: "critical" | "warning";
  clave: string;
  flag?: QualityFlag;
}

/**
 * Qué excepciones abre UN juicio. PURA. En modo «registra» ninguna. Una bandera crítica (precio
 * inventado, derivación no ejecutada) abre una crítica de inmediato, una por bandera y por día; una
 * nota bajo 50, un aviso por día. La misma respuesta puede abrir las dos: una cosa es «este tenant
 * tiene una respuesta grave» y otra «este tenant tuvo respuestas malas hoy».
 */
export function excepcionesDelJuicio(v: Veredicto, modo: ConfigDelJuez["modo"], dia: string): ExcepcionDelJuez[] {
  if (modo !== "excepciones") return [];
  const out: ExcepcionDelJuez[] = [];
  for (const f of v.flags) if (FLAGS_CRITICAS.includes(f)) out.push({ type: "bot_falla_critica", severity: "critical", clave: `${f}:${dia}`, flag: f });
  if (v.score < 50) out.push({ type: "bot_respuesta_deficiente", severity: "warning", clave: dia });
  return out;
}

/** Promedio de 24 h bajo 70 con al menos 10 juicios: la calidad del tenant está baja. PURA. */
export function calidadBaja(promedio: number | null, juicios: number): boolean {
  return promedio !== null && juicios >= 10 && promedio < 70;
}

const ROL = { cliente: "Cliente", asistente: "Bot", equipo: "Persona del equipo" } as const;
const TITULO_CRITICO: Record<string, string> = {
  precio_inventado: "dio un precio o una condición que no está en su información",
  derivacion_no_ejecutada: "dijo que derivaba a una persona y no derivó",
};

/** El detalle de la excepción: transcript, banderas, motivo y sugerencia. Corto: va a la consola. PURA. */
export function detalleDeLaExcepcion(ctx: ContextoDelJuez, v: Veredicto, conversationId: string): string {
  const turnos = ctx.turnos.map((t) => `${ROL[t.rol]}: ${t.texto.slice(0, 300)}`).join("\n");
  return [
    turnos || "(primer mensaje)",
    `Bot (juzgada, nota ${v.score}/100): ${ctx.respuesta.slice(0, 500) || "(vacía)"}`,
    "",
    `Banderas: ${v.flags.join(", ") || "ninguna"}`,
    `Motivo: ${v.motivo}`,
    v.sugerencia ? `Sugerencia (la decisión es humana; el vigilante no toca el agente): ${v.sugerencia}` : "",
    `Conversación: ${conversationId}`,
  ]
    .filter((l) => l !== "")
    .join("\n")
    .slice(0, 2_000);
}

// ───────────────────────── la pasada ─────────────────────────

export interface Candidata {
  messageId: string;
  organizationId: string;
  conversationId: string;
  agentId: string | null;
  agentVersionId: string | null;
  createdAt: Date;
  esVendedor: boolean;
}

export interface Juicio {
  veredicto: Veredicto | null;
  tokens: number;
  costUsd: number;
  modelo: string;
}

export interface DepsDelJuez {
  muestra(desde: Date, hasta: Date): Promise<Candidata[]>;
  contexto(c: Candidata): Promise<ContextoDelJuez>;
  juzgar(ctx: ContextoDelJuez): Promise<Juicio>;
  /** Guarda el juicio. `false` si ese mensaje ya estaba juzgado (otra réplica llegó antes). */
  guardar(c: Candidata, j: Juicio & { veredicto: Veredicto }): Promise<boolean>;
  /** Levanta la excepción. `false` si no quedó en la cola (la base la rechazó). */
  levantar(input: { organizationId: string; type: string; severity: "info" | "warning" | "critical"; title: string; detail: string; dedupeKey: string }): Promise<boolean>;
  /** Aviso por los canales de operación (correo/webhook) cuando la excepción no pudo quedar. */
  alertar(input: { summary: string; description: string; severity: "warning" | "critical"; dedupeKey: string }): Promise<void>;
  promedio24h(organizationId: string): Promise<{ promedio: number | null; juicios: number }>;
  gastado(): Promise<number>;
  sumarGasto(usd: number): Promise<void>;
  nombreDeOrg(organizationId: string): Promise<string>;
  /** Org donde va la excepción del tope (es de la plataforma, no de un tenant). */
  orgDePlataforma: string;
}

export interface ResumenDelJuez {
  desde: string;
  hasta: string;
  candidatas: number;
  juzgadas: number;
  sinVeredicto: number;
  yaJuzgadas: number;
  costoUsd: number;
  topeAlcanzado: boolean;
  excepciones: number;
  modo: ConfigDelJuez["modo"];
  /** Tope y gasto del día tal como los ve el worker (la pantalla los muestra de acá). */
  topeUsd: number;
  gastadoHoyUsd: number;
  ms: number;
}

export async function correrJuez(deps: DepsDelJuez, cfg: ConfigDelJuez, ventana: { desde: Date; hasta: Date }): Promise<ResumenDelJuez> {
  const t0 = Date.now();
  const dia = ventana.hasta.toISOString().slice(0, 10);
  const resumen: ResumenDelJuez = { desde: ventana.desde.toISOString(), hasta: ventana.hasta.toISOString(), candidatas: 0, juzgadas: 0, sinVeredicto: 0, yaJuzgadas: 0, costoUsd: 0, topeAlcanzado: false, excepciones: 0, modo: cfg.modo, topeUsd: cfg.topeUsd, gastadoHoyUsd: 0, ms: 0 };
  const candidatas = await deps.muestra(ventana.desde, ventana.hasta);
  resumen.candidatas = candidatas.length;
  const estimado = cfg.heuristico ? cfg.costoMockUsd : costoEstimado(cfg.modelo);
  const juzgadasPorOrg = new Set<string>();

  for (const c of candidatas) {
    // El tope se mira ANTES de gastar: un juicio que lo pasaría no se hace.
    if ((await deps.gastado()) + estimado > cfg.topeUsd) {
      resumen.topeAlcanzado = true;
      const title = `El vigilante alcanzó su tope diario de IA (US$ ${cfg.topeUsd})`;
      const detail = `El juez de calidad paró hasta mañana con ${candidatas.length - resumen.juzgadas - resumen.sinVeredicto - resumen.yaJuzgadas} respuestas sin juzgar en esta pasada. Subir VIGILANTE_IA_TOPE_USD da más muestra, no más precisión.`;
      const quedo = await deps.levantar({ organizationId: deps.orgDePlataforma, type: "vigilante_tope_alcanzado", severity: "warning", title, detail, dedupeKey: dia });
      if (quedo) resumen.excepciones++;
      // La excepción del tope vive en la org de la plataforma: si esa org no existe (variable mal
      // puesta), la base la rechaza y el aviso se perdería en silencio. Que salga por correo/webhook.
      else await deps.alertar({ summary: title, description: `${detail}\n\nNo quedó en la cola de excepciones: revisa ASSISTED_SETUP_PROVIDER_ORG_ID.`, severity: "warning", dedupeKey: `vigilante-tope:${dia}` });
      break;
    }
    const ctx = await deps.contexto(c);
    const juicio = await deps.juzgar(ctx);
    // El gasto se suma aunque el veredicto no sirva: la llamada se pagó igual.
    if (juicio.costUsd > 0) await deps.sumarGasto(juicio.costUsd);
    resumen.costoUsd += juicio.costUsd;
    if (!juicio.veredicto) {
      resumen.sinVeredicto++;
      continue;
    }
    const v = juicio.veredicto;
    if (!(await deps.guardar(c, { ...juicio, veredicto: v }))) {
      resumen.yaJuzgadas++;
      continue;
    }
    resumen.juzgadas++;
    juzgadasPorOrg.add(c.organizationId);
    const excepciones = excepcionesDelJuicio(v, cfg.modo, dia);
    if (excepciones.length) {
      const org = await deps.nombreDeOrg(c.organizationId);
      const detalle = detalleDeLaExcepcion(ctx, v, c.conversationId);
      for (const e of excepciones) {
        const quedo = await deps.levantar({
          organizationId: c.organizationId,
          type: e.type,
          severity: e.severity,
          title: e.type === "bot_falla_critica" ? `El bot de ${org} ${TITULO_CRITICO[e.flag!] ?? e.flag}` : `El bot de ${org} dio una respuesta con nota ${v.score}/100`,
          detail: detalle,
          dedupeKey: e.clave,
        });
        if (quedo) resumen.excepciones++;
      }
    }
  }

  if (cfg.modo === "excepciones") {
    for (const orgId of juzgadasPorOrg) {
      const { promedio, juicios } = await deps.promedio24h(orgId);
      if (calidadBaja(promedio, juicios)) {
        const org = await deps.nombreDeOrg(orgId);
        const quedo = await deps.levantar({
          organizationId: orgId,
          type: "bot_calidad_baja",
          severity: "critical",
          title: `La calidad del bot de ${org} está baja: ${Math.round(promedio!)}/100 en 24 h`,
          detail: `Promedio de ${juicios} respuestas juzgadas en las últimas 24 h: ${Math.round(promedio!)}/100 (umbral 70). Ver las peores en /admin/vigilante.`,
          dedupeKey: dia,
        });
        if (quedo) resumen.excepciones++;
      }
    }
  }
  resumen.costoUsd = Math.round(resumen.costoUsd * 1e6) / 1e6;
  resumen.gastadoHoyUsd = Math.round((await deps.gastado()) * 1e6) / 1e6;
  resumen.ms = Date.now() - t0;
  return resumen;
}

// ───────────────────────── dependencias reales ─────────────────────────

type ToolEvent = { name?: string; output?: unknown; isError?: boolean };

/** Las herramientas del turno, desde `messages.payload.toolEvents`. PURA. */
export function herramientasDelPayload(payload: unknown): ContextoDelJuez["herramientas"] {
  const ev = (payload as { toolEvents?: ToolEvent[] } | null)?.toolEvents;
  if (!Array.isArray(ev)) return [];
  return ev.map((e) => ({
    nombre: String(e?.name ?? "herramienta"),
    ok: e?.isError !== true,
    resultado: (typeof e?.output === "string" ? e.output : JSON.stringify(e?.output ?? "")).slice(0, 400),
  }));
}

/**
 * Un turno anterior tal como lo lee el juez: los del asistente llevan las herramientas que llamaron
 * y si los escribió OTRO agente. Sin esto el juez culpaba al agente que RECIBE una derivación de no
 * haberla hecho: 21 de 22 «derivación no ejecutada» en producción fueron falsas (23-dic-2026). PURA.
 */
export function turnoDelJuez(
  m: { direction: string; authorType: string; body: string | null; payload?: unknown; agentId?: string | null },
  agenteJuzgado: string | null,
): ContextoDelJuez["turnos"][number] {
  if (m.direction === "INBOUND") return { rol: "cliente", texto: m.body ?? "" };
  if (m.authorType !== "AGENT") return { rol: "equipo", texto: m.body ?? "" };
  const herramientas = herramientasDelPayload(m.payload).map((h) => `${h.nombre} ${h.ok ? "ok" : "ERROR"}`);
  const otroAsistente = !!(m.agentId && agenteJuzgado && m.agentId !== agenteJuzgado);
  return { rol: "asistente", texto: m.body ?? "", ...(herramientas.length ? { herramientas } : {}), ...(otroAsistente ? { otroAsistente } : {}) };
}

let vendedorCache: { clave: string; id: string | null; ts: number } | null = null;

export function depsReales(redis: IORedis, cfg: ConfigDelJuez, ahora: Date): DepsDelJuez {
  const admin = getAdminPrisma();
  const env = getEnv();
  const nombres = new Map<string, string>();

  const idDelVendedor = async (): Promise<string | null> => {
    if (!cfg.vendedor) return null;
    const clave = `${cfg.vendedor.org}/${cfg.vendedor.agente}`;
    if (vendedorCache && vendedorCache.clave === clave && Date.now() - vendedorCache.ts < HORA_MS) return vendedorCache.id;
    const org = await admin.organization.findFirst({ where: { slug: cfg.vendedor.org }, select: { id: true } });
    const a = org ? await admin.agent.findFirst({ where: { organizationId: org.id, slug: cfg.vendedor.agente, deletedAt: null }, select: { id: true } }) : null;
    vendedorCache = { clave, id: a?.id ?? null, ts: Date.now() };
    return vendedorCache.id;
  };

  const ai = () =>
    new ResilientAIProvider(createAIRouter({ anthropicApiKey: env.ANTHROPIC_API_KEY, openaiApiKey: env.OPENAI_API_KEY }), {
      maxAttempts: env.AI_MAX_ATTEMPTS,
      timeoutMs: env.AI_CALL_TIMEOUT_MS,
      fallbackModel: env.AI_FALLBACK_MODEL,
    });

  type Fila = { id: string; organization_id: string; conversation_id: string; agent_id: string | null; agent_version_id: string | null; created_at: Date };
  const aCandidata = (f: Fila, esVendedor: boolean): Candidata => ({
    messageId: f.id,
    organizationId: f.organization_id,
    conversationId: f.conversation_id,
    agentId: f.agent_id,
    agentVersionId: f.agent_version_id,
    createdAt: f.created_at,
    esVendedor,
  });

  return {
    orgDePlataforma: env.ASSISTED_SETUP_PROVIDER_ORG_ID,

    async muestra(desde, hasta) {
      const vendedor = (await idDelVendedor()) ?? "";
      // Elegibles: respuestas PÚBLICAS del bot (no borradores del copiloto ni envíos fallidos), de
      // organizaciones vivas con la IA encendida, fuera de canales MOCK en producción, aún sin juzgar.
      // `aiKillSwitch` se compara como TEXTO: un valor raro en `settings` no puede abortar la consulta.
      const generales = await admin.$queryRaw<Fila[]>`
        WITH cand AS (
          SELECT m.id, m.organization_id, m.conversation_id, m.agent_id, m.agent_version_id, m.created_at,
                 row_number() OVER (PARTITION BY m.organization_id ORDER BY random()) AS rn
            FROM messages m
            JOIN organizations o ON o.id = m.organization_id
            JOIN conversations c ON c.id = m.conversation_id
            LEFT JOIN channel_connections ch ON ch.id = c.channel_connection_id
           WHERE m.created_at >= ${desde} AND m.created_at < ${hasta}
             AND m.direction = 'OUTBOUND' AND m.author_type = 'AGENT' AND m.visibility = 'PUBLIC'
             AND m.status NOT IN ('SUGGESTED', 'FAILED')
             AND o.deleted_at IS NULL
             AND coalesce(o.settings->>'aiKillSwitch', '') <> 'true'
             AND (${cfg.incluyeMock}::boolean OR ch.type IS NULL OR ch.type::text <> 'MOCK')
             AND (${vendedor} = '' OR m.agent_id IS DISTINCT FROM ${vendedor})
             AND NOT EXISTS (SELECT 1 FROM bot_quality_reviews r WHERE r.message_id = m.id)
        )
        SELECT id, organization_id, conversation_id, agent_id, agent_version_id, created_at
          FROM cand WHERE rn <= ${MAX_POR_TENANT}
         ORDER BY rn, random()
         LIMIT ${MAX_MUESTRA}`;
      const delVendedor = vendedor
        ? await admin.$queryRaw<Fila[]>`
            SELECT m.id, m.organization_id, m.conversation_id, m.agent_id, m.agent_version_id, m.created_at
              FROM messages m
             WHERE m.agent_id = ${vendedor} AND m.created_at >= ${desde} AND m.created_at < ${hasta}
               AND m.direction = 'OUTBOUND' AND m.author_type = 'AGENT' AND m.visibility = 'PUBLIC'
               AND m.status NOT IN ('SUGGESTED', 'FAILED')
               AND NOT EXISTS (SELECT 1 FROM bot_quality_reviews r WHERE r.message_id = m.id)
             ORDER BY m.created_at
             LIMIT ${MAX_VENDEDOR}`
        : [];
      return [...generales.map((f) => aCandidata(f, false)), ...delVendedor.map((f) => aCandidata(f, true))];
    },

    async contexto(c) {
      const [mensaje, version, previos] = await Promise.all([
        admin.message.findUnique({ where: { id: c.messageId }, select: { body: true, payload: true } }),
        c.agentVersionId
          ? admin.agentVersion.findUnique({ where: { id: c.agentVersionId }, select: { systemPrompt: true } })
          : c.agentId
            ? admin.agentVersion.findFirst({ where: { agentId: c.agentId, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { systemPrompt: true } })
            : null,
        admin.message.findMany({
          where: { conversationId: c.conversationId, organizationId: c.organizationId, visibility: "PUBLIC", createdAt: { lt: c.createdAt } },
          orderBy: { createdAt: "desc" },
          take: 6,
          select: { direction: true, authorType: true, body: true, payload: true, agentId: true },
        }),
      ]);
      return {
        negocio: version?.systemPrompt ?? "",
        turnos: previos.reverse().map((m) => turnoDelJuez(m, c.agentId)),
        herramientas: herramientasDelPayload(mensaje?.payload),
        respuesta: mensaje?.body ?? "",
      };
    },

    async juzgar(ctx) {
      if (cfg.heuristico) return { veredicto: juezHeuristico(ctx), tokens: 0, costUsd: cfg.costoMockUsd, modelo: "heuristico" };
      try {
        const r = await ai().chat({ model: cfg.modelo, system: PROMPT_DEL_JUEZ, messages: [{ role: "user", content: armarPedidoAlJuez(ctx) }], maxTokens: 400 });
        return { veredicto: parsearVeredicto(r.text), tokens: r.usage.inputTokens + r.usage.outputTokens, costUsd: r.usage.costUsd, modelo: r.model ?? cfg.modelo };
      } catch (e) {
        console.error("juez de calidad:", (e as Error).message?.slice(0, 200));
        return { veredicto: null, tokens: 0, costUsd: 0, modelo: cfg.modelo };
      }
    },

    async guardar(c, j) {
      const n = await admin.$executeRaw`
        INSERT INTO bot_quality_reviews (id, organization_id, conversation_id, message_id, agent_id, score, flags, motivo, sugerencia, judge_model, tokens, cost_usd, created_at)
        VALUES (gen_random_uuid()::text, ${c.organizationId}, ${c.conversationId}, ${c.messageId}, ${c.agentId}, ${j.veredicto.score},
                ${j.veredicto.flags}::text[], ${j.veredicto.motivo}, ${j.veredicto.sugerencia || null}, ${j.modelo}, ${j.tokens}, ${j.costUsd}::numeric, now())
        ON CONFLICT (message_id) DO NOTHING`;
      return n > 0;
    },

    levantar: (input) => raiseException(admin, input),

    // Dedupe de UN DÍA en Redis (el juez corre cada hora: con el dedupe en memoria de una hora volvería a
    // avisar cada pasada). El `set` de ioredis acepta EX/NX; su tipo con sobrecargas no calza con la firma
    // mínima de `opsAlert`, de ahí la conversión.
    alertar: (input) => opsAlert({ summary: input.summary, description: input.description, severity: input.severity }, { connection: redis as never, dedupeKey: input.dedupeKey, dedupeSeconds: 86_400 }),

    async promedio24h(organizationId) {
      const r = await admin.botQualityReview.aggregate({
        where: { organizationId, createdAt: { gte: new Date(ahora.getTime() - 24 * HORA_MS) } },
        _avg: { score: true },
        _count: { _all: true },
      });
      return { promedio: r._avg.score ?? null, juicios: r._count._all };
    },

    async gastado() {
      return Number(await redis.get(gastoDelDiaKey(ahora)).catch(() => null)) || 0;
    },

    async sumarGasto(usd) {
      const k = gastoDelDiaKey(ahora);
      await redis.incrbyfloat(k, usd).catch(() => undefined);
      await redis.expire(k, 3 * 86_400).catch(() => undefined);
    },

    async nombreDeOrg(id) {
      if (!nombres.has(id)) {
        const o = await admin.organization.findUnique({ where: { id }, select: { name: true } });
        nombres.set(id, o?.name ?? id);
      }
      return nombres.get(id)!;
    },
  };
}

/**
 * Una pasada real: desde la última hasta ahora. El cerrojo evita dos pasadas a la vez (dos réplicas
 * del worker); el único de `message_id` evita juzgar dos veces aunque el cerrojo falle.
 * `opts.ventana` existe para la prueba de carga, que juzga horas simuladas del pasado.
 */
export async function runBotQualityJudge(redis: IORedis, opts: { ahora?: Date; ventana?: { desde: Date; hasta: Date } } = {}): Promise<ResumenDelJuez | null> {
  const cfg = configDelJuez(process.env);
  if (!cfg.encendido) return null;
  const ahora = opts.ahora ?? new Date();
  const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 1800, "NX").catch(() => "OK");
  if (tomado === null) return null;
  try {
    let ventana = opts.ventana;
    if (!ventana) {
      const raw = await redis.get(ULTIMA_KEY).catch(() => null);
      const ultima = raw ? (JSON.parse(raw) as { hasta?: string }) : null;
      ventana = ventanaDelJuez(ultima?.hasta ? Date.parse(ultima.hasta) : null, ahora);
    }
    const resumen = await correrJuez(depsReales(redis, cfg, ahora), cfg, ventana);
    if (!opts.ventana) await redis.set(ULTIMA_KEY, JSON.stringify({ ts: Date.now(), ...resumen }), "EX", 7 * 86_400).catch(() => undefined);
    if (resumen.juzgadas || resumen.topeAlcanzado) {
      console.log(`⚖ juez de calidad: ${resumen.juzgadas}/${resumen.candidatas} juzgadas · US$ ${resumen.costoUsd} · ${resumen.excepciones} excepción(es) · modo ${resumen.modo}`);
    }
    return resumen;
  } finally {
    await redis.del(LOCK_KEY).catch(() => undefined);
  }
}

export function startBotQualityJudge(redis: IORedis): () => void {
  const correr = () => void runBotQualityJudge(redis).catch((e) => console.error("juez de calidad:", (e as Error).message));
  const cada = setInterval(correr, HORA_MS);
  cada.unref?.();
  const primera = setTimeout(correr, 5 * 60_000);
  primera.unref?.();
  return () => {
    clearInterval(cada);
    clearTimeout(primera);
  };
}
