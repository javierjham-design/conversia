import { beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { CREDIT_POLICY_SEED, parseCreditPolicy } from "@conversia/agents";

/**
 * UN MODELO SIN TARIFA NO SE PUEDE CONFIGURAR (prelanzamiento, 12-dic-2026).
 *
 * El modelo de TODA la organización (`POST /platform/organizations/:id/config`, `ai.model`)
 * aceptaba cualquier texto de 1 a 60 caracteres. Un nombre mal escrito quedaba guardado y cada
 * respuesta del bot se cobraba premium —50 créditos—: el plan mensual (400) en 8 mensajes, y la
 * única señal era una excepción que llegaba después del cobro. Acá se prueba que los TRES
 * caminos que fijan un modelo desde el Super Admin lo rechazan con el mensaje exacto, y que
 * NO escriben nada cuando lo rechazan.
 */

const MENSAJE = 'Modelo "gpt-4o-mini-typo" sin peso de créditos: agrégalo a la política de Créditos IA antes de usarlo';

const modelChange = vi.hoisted(() => ({
  applyAgentModel: vi.fn(async (..._a: unknown[]) => undefined),
  clearPendingModelChange: vi.fn(async (..._a: unknown[]) => undefined),
  savePendingModelChange: vi.fn(async (..._a: unknown[]) => undefined),
  buildImpact: vi.fn(async (..._a: unknown[]) => ({})),
  planChargesAiCredits: vi.fn(async (..._a: unknown[]) => false),
}));

vi.mock("../src/agents/model-change", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agents/model-change")>()),
  ...modelChange,
}));

vi.mock("../src/agents/model-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agents/model-policy")>()),
  readAiModelPolicy: async () => CREDIT_POLICY_SEED,
  defaultAgentModel: async () => "gpt-4o-mini",
}));

import { rechazoModeloSinTarifa } from "../src/agents/model-policy";
import { PlatformController } from "../src/platform/platform.controller";
import type { PlatformRequest } from "../src/platform/platform.guard";

describe("rechazoModeloSinTarifa (la regla, pura)", () => {
  it.each([
    ["gpt-4o-mini", null],
    ["claude-haiku-4-5", null],
    [" gpt-4o ", null],
    [null, null], // heredar
    ["", null], // heredar
    ["gpt-4o-mini-typo", MENSAJE],
    ["constructor", 'Modelo "constructor" sin peso de créditos: agrégalo a la política de Créditos IA antes de usarlo'],
  ] as const)("%s → %s", (model, esperado) => {
    expect(rechazoModeloSinTarifa(model, CREDIT_POLICY_SEED)).toBe(esperado);
  });

  it("un modelo que el dueño agregó a la política sin desplegar se acepta", () => {
    const p = parseCreditPolicy({ models: { "modelo-nuevo": { level: "plus", credits: 3 } } });
    expect(rechazoModeloSinTarifa("modelo-nuevo", p)).toBeNull();
  });
});

function makeCtl() {
  const escrituras: string[] = [];
  const admin: any = {
    organization: {
      findUnique: async () => ({ id: "org_1", brand: "conversia", name: "Org", settings: {} }),
      update: async () => {
        escrituras.push("organization.update");
        return {};
      },
    },
    agent: {
      findFirst: async () => ({ id: "ag_1", name: "Recepción", organizationId: "org_1" }),
      update: async () => {
        escrituras.push("agent.update");
        return {};
      },
    },
    agentVersion: {
      findFirst: async () => ({ id: "v1", version: 1, status: "PUBLISHED", config: {} }),
      update: async () => {
        escrituras.push("agentVersion.update");
        return { version: 1 };
      },
      create: async () => {
        escrituras.push("agentVersion.create");
        return { version: 2 };
      },
    },
    auditLog: { create: async () => ({}) },
  };
  const prisma: any = { admin, withTenant: (_o: string, fn: any) => fn(admin) };
  const queues: any = { notify: async () => undefined };
  const ctl = new PlatformController(prisma, {} as any, {} as any, queues, {} as any);
  return { ctl, escrituras };
}

const req = { platformAdmin: { sub: "sa_1", brand: "conversia", role: "owner" } } as unknown as PlatformRequest;

async function rechazo(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return (e as BadRequestException).message;
  }
  throw new Error("se esperaba un 400 y la llamada pasó");
}

beforeEach(() => {
  for (const f of Object.values(modelChange)) f.mockClear();
});

describe("modelo de UN agente (POST /platform/organizations/:id/agents/:agentId/model)", () => {
  it("con un nombre fuera de la política → 400 con el mensaje exacto, y no aplica nada", async () => {
    const { ctl, escrituras } = makeCtl();
    expect(await rechazo(ctl.setAgentModel("org_1", "ag_1", { model: "gpt-4o-mini-typo" }, req))).toBe(MENSAJE);
    expect(modelChange.applyAgentModel).not.toHaveBeenCalled();
    expect(escrituras).toEqual([]);
  });

  it("forzado tampoco: un modelo sin tarifa no se fuerza", async () => {
    const { ctl } = makeCtl();
    const p = ctl.setAgentModel("org_1", "ag_1", { model: "gpt-4o-mini-typo", force: true, reason: "lo pidió el cliente por teléfono" }, req);
    expect(await rechazo(p)).toBe(MENSAJE);
    expect(modelChange.applyAgentModel).not.toHaveBeenCalled();
  });

  it("con un modelo de la política → se aplica", async () => {
    const { ctl } = makeCtl();
    const r = await ctl.setAgentModel("org_1", "ag_1", { model: "gpt-4o-mini" }, req);
    expect(r).toMatchObject({ ok: true, model: "gpt-4o-mini" });
    expect(modelChange.applyAgentModel).toHaveBeenCalledWith("org_1", "ag_1", "gpt-4o-mini");
  });

  it("null (heredar del tenant) sigue funcionando", async () => {
    const { ctl } = makeCtl();
    const r = await ctl.setAgentModel("org_1", "ag_1", { model: null }, req);
    expect(r).toMatchObject({ ok: true, model: null });
  });
});

describe("modelo de TODA la organización (POST /platform/organizations/:id/config)", () => {
  it("con un nombre fuera de la política → 400 con el mensaje exacto, y no guarda la org", async () => {
    const { ctl, escrituras } = makeCtl();
    expect(await rechazo(ctl.setConfig("org_1", { ai: { model: "gpt-4o-mini-typo" } }, req))).toBe(MENSAJE);
    expect(escrituras).toEqual([]);
  });

  it("forceModel no salta la regla", async () => {
    const { ctl, escrituras } = makeCtl();
    expect(await rechazo(ctl.setConfig("org_1", { ai: { model: "gpt-4o-mini-typo" }, forceModel: true }, req))).toBe(MENSAJE);
    expect(escrituras).toEqual([]);
  });

  it("con un modelo de la política → guarda", async () => {
    const { ctl, escrituras } = makeCtl();
    await ctl.setConfig("org_1", { ai: { model: "gpt-4o-mini" } }, req);
    expect(escrituras).toEqual(["organization.update"]);
  });

  it("los otros campos de la config no pasan por la regla", async () => {
    const { ctl, escrituras } = makeCtl();
    await ctl.setConfig("org_1", { aiKillSwitch: true }, req);
    expect(escrituras).toEqual(["organization.update"]);
  });
});

describe("modelo del BORRADOR de un agente (PUT /platform/organizations/:id/agents/:agentId/draft)", () => {
  const borrador = (config: Record<string, unknown>) => ({ systemPrompt: "Eres el asistente de la clínica: responde breve y amable.", config, tools: [] });

  it("con config.model fuera de la política → 400 con el mensaje exacto, y no crea versión", async () => {
    const { ctl, escrituras } = makeCtl();
    expect(await rechazo(ctl.agentDraft("org_1", "ag_1", borrador({ model: "gpt-4o-mini-typo" }), req))).toBe(MENSAJE);
    expect(escrituras).toEqual([]);
  });

  it("con un modelo de la política, o sin modelo (hereda), guarda el borrador", async () => {
    for (const config of [{ model: "gpt-4o-mini" }, {}, { model: "" }]) {
      const { ctl, escrituras } = makeCtl();
      const r = await ctl.agentDraft("org_1", "ag_1", borrador(config), req);
      expect(r).toMatchObject({ ok: true });
      expect(escrituras).toEqual(["agentVersion.create"]);
    }
  });
});
