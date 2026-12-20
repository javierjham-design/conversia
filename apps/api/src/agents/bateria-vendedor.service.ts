import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { getEnv } from "@conversia/config";
import { raiseException, resolveException } from "@conversia/database";
import { vigilanteGastoKey } from "@conversia/types";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { runAgentTest } from "./agent-test";
import { correrBateria, type DepsDeLaBateria, type ResultadoDeLaBateria, type Vendedor } from "./bateria-vendedor";

export const BATERIA_KEY = "conversia:vigilante:bateria";
const LOCK_KEY = "conversia:vigilante:bateria:lock";
const HORA_MS = 3_600_000;

const numero = (v: string | undefined, porDefecto: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : porDefecto;
};

/**
 * VIGILANTE V3 (ADR-26) — corre la batería del bot vendedor cada hora (la primera, 10 min después de
 * arrancar) y a pedido desde la consola. Vive en la API porque usa el probador (`runAgentTest`). Con
 * varias réplicas de la API, un cerrojo en Redis hace que corra una sola. `VIGILANTE_BATERIA=off` la
 * apaga. Sin vendedor configurado (o en un entorno que no lo tiene, como la simulación), no hace nada.
 */
@Injectable()
export class BateriaVendedorService implements OnModuleInit, OnModuleDestroy {
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(
    private prisma: PrismaService,
    private queues: QueueService,
  ) {}

  onModuleInit() {
    if (process.env.VITEST || (process.env.VIGILANTE_BATERIA ?? "on").toLowerCase() === "off") return;
    const correr = () => void this.correr().catch((e) => console.error("batería del vendedor:", (e as Error).message));
    const cada = setInterval(correr, HORA_MS);
    const primera = setTimeout(correr, 10 * 60_000);
    cada.unref?.();
    primera.unref?.();
    this.timers.push(cada, primera);
  }

  onModuleDestroy() {
    for (const t of this.timers) clearTimeout(t);
  }

  /** Una corrida. `null` = otra réplica (u otro pedido) la está corriendo. */
  async correr(): Promise<ResultadoDeLaBateria | null> {
    const redis = this.queues.connection;
    const tomado = await redis.set(LOCK_KEY, String(process.pid), "EX", 30 * 60, "NX").catch(() => "OK");
    if (tomado === null) return null;
    try {
      const mock = getEnv().AI_PROVIDER === "mock";
      const costoMock = numero(process.env.VIGILANTE_JUEZ_MOCK_COSTO_USD, 0);
      const r = await correrBateria(this.deps(mock, costoMock), {
        topeUsd: numero(process.env.VIGILANTE_IA_TOPE_USD, 3),
        // Reserva por turno: el prompt del vendedor es largo (~6.000 tokens) y puede correr con un
        // modelo mayor que gpt-4o-mini.
        costoEstimadoPorTurno: mock ? costoMock : 0.004,
      });
      if (!r.ok && !r.sinVendedor) console.log(`🛒 batería del vendedor: ${r.escenarios.filter((e) => !e.ok).length} escenario(s) fallaron · fallos seguidos ${r.fallosSeguidos}`);
      return r;
    } finally {
      await redis.del(LOCK_KEY).catch(() => undefined);
    }
  }

  private deps(mock: boolean, costoMock: number): DepsDeLaBateria {
    const db = this.prisma.admin;
    const redis = this.queues.connection;
    return {
      ahora: () => Date.now(),

      async vendedor(): Promise<Vendedor | null> {
        const [orgSlug, agenteSlug] = (process.env.VIGILANTE_VENDEDOR ?? "tubot/conversia-ventas").split("/").map((s) => s.trim());
        if (!orgSlug || !agenteSlug) return null;
        const org = await db.organization.findFirst({ where: { slug: orgSlug, deletedAt: null }, select: { id: true, name: true } });
        if (!org) return null;
        const agente = await db.agent.findFirst({ where: { organizationId: org.id, slug: agenteSlug, deletedAt: null, active: true }, select: { id: true, name: true } });
        if (!agente) return null;
        const version = await db.agentVersion.findFirst({ where: { agentId: agente.id, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { systemPrompt: true, config: true, tools: true } });
        if (!version) return null;
        return {
          orgId: org.id,
          agentId: agente.id,
          nombre: agente.name,
          version: { systemPrompt: version.systemPrompt, config: (version.config ?? {}) as Record<string, unknown>, tools: Array.isArray(version.tools) ? (version.tools as string[]) : [] },
        };
      },

      async catalogo() {
        // El catálogo VIGENTE de Conversia: si el dueño cambia el precio, la batería exige el nuevo.
        const p = await db.plan.findFirst({
          where: { brand: "conversia", active: true, OR: [{ code: { contains: "trimestral", mode: "insensitive" } }, { name: { contains: "trimestral", mode: "insensitive" } }] },
          orderBy: { order: "asc" },
          select: { name: true, priceClp: true },
        });
        return { trimestral: p ? { nombre: p.name, priceClp: Number(p.priceClp) } : null };
      },

      conversar: async (v, mensajes) => {
        try {
          const r = await runAgentTest(
            this.prisma,
            v.orgId,
            v.agentId,
            { systemPrompt: v.version.systemPrompt, config: v.version.config as never, tools: v.version.tools, actions: v.version.config.actions as never, messages: mensajes },
            { platformBilled: true },
          );
          if (!r.ok) return { reply: "", costUsd: 0, bloqueado: ("error" in r && r.error) || "el probador no respondió" };
          const costo = (r as { usage?: { costUsd?: number } }).usage?.costUsd ?? 0;
          return { reply: (r as { reply?: string | null }).reply ?? "", costUsd: costo > 0 ? costo : mock ? costoMock : 0 };
        } catch (e) {
          return { reply: "", costUsd: 0, bloqueado: (e as Error).message.slice(0, 200) };
        }
      },

      async estadoAnterior() {
        const raw = await redis.get(BATERIA_KEY).catch(() => null);
        try {
          return raw ? (JSON.parse(raw) as { fallosSeguidos: number }) : null;
        } catch {
          return null;
        }
      },

      async guardar(r) {
        await redis.set(BATERIA_KEY, JSON.stringify(r), "EX", 7 * 86_400).catch(() => undefined);
      },

      levantar: (input) => raiseException(db, input),

      async resolver(organizationId) {
        await resolveException(db, { organizationId, type: "bateria_vendedor", resolution: "La batería del vendedor volvió a pasar." });
      },

      async gastado() {
        return Number(await redis.get(vigilanteGastoKey(new Date())).catch(() => null)) || 0;
      },

      async sumarGasto(usd) {
        const k = vigilanteGastoKey(new Date());
        await redis.incrbyfloat(k, usd).catch(() => undefined);
        await redis.expire(k, 3 * 86_400).catch(() => undefined);
      },
    };
  }
}
