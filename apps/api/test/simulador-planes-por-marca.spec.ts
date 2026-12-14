import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * EL DEFECTO (10-dic-2026): el probador del agente Comercial de TuBot cotizaba los planes de
 * Conversia (mensual, bimestral, trimestral) como si fueran de TuBot, porque listPlans del
 * sandbox leía el catálogo global sin filtrar por la marca del tenant. El worker sí filtra
 * (tool-services.ts): el probador tiene que mostrar los MISMOS planes que ve el cliente.
 */
const estado = { brand: "tubot", consultasDePlanes: [] as Array<Record<string, unknown>>, planes: [] as Array<Record<string, unknown>> };

const plan = (code: string, brand: string, isPublic = true) => ({
  code,
  name: code,
  brand,
  isPublic,
  active: true,
  priceClp: 10000,
  priceUsd: 10,
  priceClpYearly: null,
  priceUsdYearly: null,
  features: null,
  limits: null,
  trialDays: 7,
});

const tx = {
  schedulingConnection: { findFirst: async () => null },
  organization: { findUnique: async () => ({ brand: estado.brand, timezone: "America/Santiago" }) },
  clinic: { findMany: async () => [] },
  professional: { findMany: async () => [] },
  service: { findMany: async () => [] },
  plan: {
    findMany: async ({ where }: { where: Record<string, unknown> }) => {
      estado.consultasDePlanes.push(where);
      return estado.planes.filter((p) => {
        if (where.brand && p.brand !== where.brand) return false;
        if (where.isPublic !== undefined && p.isPublic !== where.isPublic) return false;
        const code = where.code as { not?: string } | undefined;
        if (code?.not && p.code === code.not) return false;
        return true;
      });
    },
  },
};

vi.mock("@conversia/database", () => ({
  withTenant: async (_org: string, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  resolveAgentByNameOrSlug: async () => null,
}));

import { buildSandboxServices } from "../src/agents/agent-sandbox";

async function planesQueVeElProbador() {
  const services = await buildSandboxServices("org1", { contact: { phone: "+56911111111" } as never, simulated: [] });
  return (await services.listPlans()).map((p) => p.code);
}

describe("probador: planes por marca del tenant", () => {
  beforeEach(() => {
    estado.consultasDePlanes = [];
    estado.planes = [
      plan("tubot_starter", "tubot"),
      plan("tubot_pro", "tubot"),
      plan("conversia_mensual", "conversia", false),
      plan("conversia_trimestral", "conversia", false),
      plan("conversia_v2_trial", "conversia", false),
    ];
  });

  it("EL DEFECTO: un tenant TuBot NO ve los planes de Conversia", async () => {
    estado.brand = "tubot";
    const codes = await planesQueVeElProbador();
    expect(codes).toEqual(["tubot_starter", "tubot_pro"]);
    expect(codes.some((c) => c.startsWith("conversia_"))).toBe(false);
    expect(estado.consultasDePlanes.every((w) => w.brand === "tubot")).toBe(true);
  });

  it("un tenant Conversia ve sus planes aunque no sean públicos, y nunca el de prueba interno", async () => {
    estado.brand = "conversia";
    const codes = await planesQueVeElProbador();
    expect(codes).toEqual(["conversia_mensual", "conversia_trimestral"]);
    expect(codes).not.toContain("conversia_v2_trial");
    expect(codes.some((c) => c.startsWith("tubot_"))).toBe(false);
  });

  it("si la organización no declara marca, se trata como TuBot", async () => {
    estado.brand = undefined as unknown as string;
    const codes = await planesQueVeElProbador();
    expect(codes).toEqual(["tubot_starter", "tubot_pro"]);
  });
});
