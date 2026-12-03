import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A6 — CUENTA SUSPENDIDA O VENCIDA: el turno hacía `return` a secas. El cliente final escribía
 * y no recibía NADA, y el dueño no se enteraba de que su bot estaba callado.
 *
 * Se prueba la regla (tabla) y además el turno REAL de punta a punta con la base y la frase de
 * respaldo dobladas: una regla bien escrita que el turno no llama no arregla nada.
 */

const estado = {
  org: { id: "org1", status: "ACTIVE", settings: {} as Record<string, unknown>, brand: "conversia", timezone: "America/Santiago" } as Record<string, unknown>,
  eventos: [] as Array<Record<string, unknown>>,
  sub: null as null | { status: string; periodEnd: Date },
};

const tx = {
  conversation: {
    findUnique: async () => ({ id: "c1", aiEnabled: true, activeAgentId: null, channelConnectionId: null, clinicId: null, contact: { id: "k1" } }),
  },
  agent: { findUnique: async () => ({ id: "a1", active: true, slug: "recepcion" }) },
  agentVersion: { findFirst: async () => ({ id: "v1", config: {}, tools: [] }) },
  organization: { findUnique: async () => estado.org },
  clinic: { findFirst: async () => null, findUnique: async () => null },
  message: { findMany: async () => [] },
  integrationEvent: { create: async ({ data }: { data: Record<string, unknown> }) => void estado.eventos.push(data) },
  subscription: { findFirst: async () => estado.sub },
};

vi.mock("@conversia/database", () => ({
  withTenant: async (_org: string, fn: (t: unknown) => unknown) => fn(tx),
  getAdminPrisma: () => tx,
  getPrisma: () => tx,
  raiseException: async () => true,
  resolveAgentByNameOrSlug: async () => null,
}));

const pauseAiWithFallback = vi.fn(async (_org: string, _conv: string, _motivo: string) => undefined);
vi.mock("./ai-paused-fallback", () => ({ pauseAiWithFallback: (o: string, c: string, m: string) => pauseAiWithFallback(o, c, m) }));

import { corteDeServicio } from "./corte-de-servicio";
import { runAgentTurn } from "./agent-turn";

beforeEach(() => {
  pauseAiWithFallback.mockClear();
  estado.eventos = [];
  estado.org = { id: "org1", status: "ACTIVE", settings: {}, brand: "conversia", timezone: "America/Santiago" };
  estado.sub = null;
});

describe("A6 — la regla", () => {
  it("suspendida o cancelada → corte con aviso", () => {
    expect(corteDeServicio({ orgStatus: "SUSPENDED" })?.tipo).toBe("ai.org_suspended");
    expect(corteDeServicio({ orgStatus: "CANCELLED" })?.tipo).toBe("ai.org_suspended");
  });
  it("vencida → corte con aviso", () => {
    expect(corteDeServicio({ vigente: false })?.tipo).toBe("ai.expired");
  });
  it("activa y vigente → no corta", () => {
    expect(corteDeServicio({ orgStatus: "ACTIVE", vigente: true })).toBeNull();
    expect(corteDeServicio({ orgStatus: "TRIAL" })).toBeNull();
  });
  it("el aviso le dice al dueño qué pasó y qué hacer", () => {
    expect(corteDeServicio({ orgStatus: "SUSPENDED" })!.motivo).toMatch(/suspendida.*Cobros/);
    expect(corteDeServicio({ vigente: false })!.motivo).toMatch(/venció.*Cobros/);
  });
});

describe("A6 — el turno real ya no deja mudo al cliente", () => {
  it("cuenta SUSPENDIDA: frase de respaldo + aviso, y el registro de siempre", async () => {
    estado.org = { ...estado.org, status: "SUSPENDED" };
    await runAgentTurn({ organizationId: "org1", conversationId: "c1", agentSlug: "recepcion" });
    expect(pauseAiWithFallback, "el cliente no recibió nada y el dueño no se enteró").toHaveBeenCalledTimes(1);
    expect(pauseAiWithFallback.mock.calls[0][1]).toBe("c1");
    expect(pauseAiWithFallback.mock.calls[0][2]).toMatch(/suspendida/);
    expect(estado.eventos.map((e) => e.type)).toEqual(["ai.org_suspended"]);
  });

  it("VIGENCIA vencida (sin suscripción que la cubra): igual", async () => {
    estado.org = { ...estado.org, settings: { validUntil: "2020-01-01T00:00:00Z" } };
    await runAgentTurn({ organizationId: "org1", conversationId: "c1", agentSlug: "recepcion" });
    expect(pauseAiWithFallback).toHaveBeenCalledTimes(1);
    expect(pauseAiWithFallback.mock.calls[0][2]).toMatch(/venció/);
    expect(estado.eventos.map((e) => e.type)).toEqual(["ai.expired"]);
  });
});
