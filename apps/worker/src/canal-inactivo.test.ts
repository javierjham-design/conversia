import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * UN CANAL INACTIVO O EN ERROR NO RESPONDE NI COBRA (prelanzamiento, 12-dic-2026).
 *
 * Después de desautorizar la app en Meta (el canal queda `inactive`) o de apagarlo a mano, el
 * turno del agente usaba `defaultAgentId` sin mirar el estado del canal: el asistente seguía
 * contestando y cobrando. Se prueba la regla (tabla) y el turno REAL con la base doblada: con el
 * canal apagado no carga ni el agente (no hay modelo ni débito posibles), deja UN rastro por hora,
 * y con el canal activo sigue igual que siempre.
 */

const estado = {
  canal: { status: "inactive", defaultAgentId: "a1" } as { status: string; defaultAgentId: string | null } | null,
  eventos: [] as Array<Record<string, unknown>>,
  eventoReciente: null as null | { id: string },
  cargoAgente: 0,
  cargoOrg: 0,
};

const tx = {
  conversation: {
    findUnique: async () => ({ id: "c1", aiEnabled: true, activeAgentId: null, channelConnectionId: estado.canal ? "ch1" : null, clinicId: null, contact: { id: "k1" } }),
  },
  channelConnection: { findUnique: async () => estado.canal },
  agent: {
    findUnique: async () => {
      estado.cargoAgente++;
      return { id: "a1", active: true, slug: "recepcion" };
    },
  },
  agentVersion: { findFirst: async () => ({ id: "v1", config: {}, tools: [] }) },
  organization: {
    findUnique: async () => {
      estado.cargoOrg++;
      return { id: "org1", status: "SUSPENDED", settings: {}, brand: "conversia", timezone: "America/Santiago" };
    },
  },
  clinic: { findFirst: async () => null, findUnique: async () => null },
  message: { findMany: async () => [] },
  integrationEvent: {
    findFirst: async () => estado.eventoReciente,
    create: async ({ data }: { data: Record<string, unknown> }) => void estado.eventos.push(data),
  },
  subscription: { findFirst: async () => null },
};

vi.mock("@conversia/database", () => ({
  withTenant: async (_org: string, fn: (t: unknown) => unknown) => fn(tx),
  getAdminPrisma: () => tx,
  getPrisma: () => tx,
  raiseException: async () => true,
  resolveAgentByNameOrSlug: async () => null,
}));

// El cerrojo por conversación vive en Redis: acá se dobla (en CI no hay Redis, y con el de la
// máquina la prueba pasaba por casualidad).
vi.mock("./conversation-lock", () => ({ newLockToken: () => "t", acquireConversationLock: async () => true, releaseConversationLock: async () => undefined }));
vi.mock("./agent-turn-queue", () => ({ requeueAgentTurn: async () => undefined }));

const pauseAiWithFallback = vi.fn(async (_org: string, _conv: string, _motivo: string) => undefined);
vi.mock("./ai-paused-fallback", () => ({ pauseAiWithFallback: (o: string, c: string, m: string) => pauseAiWithFallback(o, c, m) }));

import { canalAtiende, estadoAlRecibir } from "./canal-atiende";
import { runAgentTurn } from "./agent-turn";

beforeEach(() => {
  pauseAiWithFallback.mockClear();
  estado.canal = { status: "inactive", defaultAgentId: "a1" };
  estado.eventos = [];
  estado.eventoReciente = null;
  estado.cargoAgente = 0;
  estado.cargoOrg = 0;
});

describe("la regla", () => {
  it.each([
    ["active", true],
    ["inactive", false],
    ["error", false],
    ["pending", false],
    [null, true], // sin canal (conversaciones viejas, simulador): se atiende como siempre
    [undefined, true],
  ] as const)("canal %s → atiende %s", (status, atiende) => {
    expect(canalAtiende(status)).toBe(atiende);
  });

  it("al recibir por un canal que no atiende, la conversación abierta queda PENDIENTE", () => {
    expect(estadoAlRecibir("inactive", "OPEN")).toBe("PENDING");
    expect(estadoAlRecibir("error", "OPEN")).toBe("PENDING");
    expect(estadoAlRecibir("inactive", "PENDING")).toBe("PENDING");
    expect(estadoAlRecibir("active", "OPEN")).toBe("OPEN");
    expect(estadoAlRecibir(null, "OPEN")).toBe("OPEN");
  });
});

describe("el turno real con el canal apagado", () => {
  it.each(["inactive", "error"])("canal %s: no carga el agente ni la org (sin modelo, sin débito) y deja el rastro", async (status) => {
    estado.canal = { status, defaultAgentId: "a1" };
    await runAgentTurn({ organizationId: "org1", conversationId: "c1" });
    expect(estado.cargoAgente, "cargó el agente: el turno siguió de largo").toBe(0);
    expect(estado.cargoOrg, "cargó la organización: el turno siguió hacia el modelo").toBe(0);
    expect(pauseAiWithFallback, "no se le manda la frase de respaldo: nadie responde solo").not.toHaveBeenCalled();
    expect(estado.eventos).toHaveLength(1);
    expect(estado.eventos[0]).toMatchObject({ type: "channel.inactive_no_reply", status: "info", payload: { conversationId: "c1", channelStatus: status } });
    expect(String(estado.eventos[0]!.message)).toMatch(/Actívalo desde Canales/);
  });

  it("un rastro por conversación y hora: si ya hay uno reciente, no se repite", async () => {
    estado.eventoReciente = { id: "ev1" };
    await runAgentTurn({ organizationId: "org1", conversationId: "c1" });
    expect(estado.eventos).toHaveLength(0);
    expect(estado.cargoAgente).toBe(0);
  });

  it("con el canal ACTIVO el turno sigue como siempre (carga agente y org)", async () => {
    estado.canal = { status: "active", defaultAgentId: "a1" };
    await runAgentTurn({ organizationId: "org1", conversationId: "c1" });
    expect(estado.cargoAgente).toBeGreaterThan(0);
    expect(estado.cargoOrg).toBeGreaterThan(0);
    expect(estado.eventos.map((e) => e.type)).not.toContain("channel.inactive_no_reply");
  });

  it("sin canal (conversación vieja) también sigue como siempre", async () => {
    estado.canal = null;
    await runAgentTurn({ organizationId: "org1", conversationId: "c1", agentSlug: "recepcion" });
    expect(estado.cargoOrg).toBeGreaterThan(0);
  });
});
