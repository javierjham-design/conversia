import { describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { runWithContext, type RequestContext } from "../src/tenancy/context";
import { ChargingController } from "../src/charging/charging.controller";
import { CODIGO_COBRO_NO_LISTO, PANTALLA_COBRAR_CONVERSIA, avisoCobroNoListo } from "../src/charging/charging-aviso";
import { NAVIGATE_ALLOWED } from "../src/assistant/actions";
import { accionesParaPaso, pasoConocido } from "../src/assistant/setup-logic";
import { runSetupTool, setupToolSpecs, type SetupToolCtx } from "../src/assistant/setup-tools";
import { AssistantService } from "../src/assistant/assistant.service";
import type { PrismaService } from "../src/prisma.service";

/**
 * COBRAR A TUS CLIENTES — lo que la API y Convi tienen que saber de la pantalla nueva.
 *
 * La bandeja de Conversia respondía «Actívalo en Configuración → Cobros» al pedir un link de
 * pago sin el cobro activado. Esa pantalla es de TuBot; en Conversia «Cobros» es el plan del
 * dueño y el cobro a sus clientes vive en Caja → Cobrar a clientes. Y Convi, ante «quiero que
 * mi bot cobre», no tenía cómo llevarlo a ninguna parte.
 */

describe("el aviso nombra la pantalla que existe en cada marca", () => {
  it("Conversia manda a Caja → Cobrar a clientes, nunca a Configuración", () => {
    for (const motivo of ["apagado", "sin_llaves_flow", "sin_llaves_getnet"] as const) {
      const t = avisoCobroNoListo("conversia", motivo);
      expect(t).toContain("Caja → Cobrar a clientes");
      expect(t).not.toMatch(/Configuraci[oó]n/);
    }
    expect(avisoCobroNoListo("conversia", "sin_llaves_getnet")).toMatch(/Getnet/);
  });

  it("TuBot conserva sus textos letra por letra", () => {
    expect(avisoCobroNoListo("tubot", "apagado")).toBe("El cobro no está configurado. Actívalo en Configuración → Cobros.");
    expect(avisoCobroNoListo("tubot", "sin_llaves_flow")).toBe("Primero guarda tus credenciales de Flow.");
    expect(avisoCobroNoListo("tubot", "sin_llaves_getnet")).toBe("Primero guarda tus credenciales de Getnet.");
  });

  it("la pantalla que nombra es la misma a la que Convi puede llevar", () => {
    expect(NAVIGATE_ALLOWED as readonly string[]).toContain(PANTALLA_COBRAR_CONVERSIA);
  });
});

function controladorCon(org: { brand: string; settings: Record<string, unknown> }, credencial: unknown = null) {
  const tx = {
    organization: { findUnique: vi.fn().mockResolvedValue({ ...org, currency: "CLP" }) },
    conversation: { findUnique: vi.fn().mockResolvedValue(null) },
    customerPayment: { create: vi.fn() },
  };
  const prisma = {
    withTenant: vi.fn(async (_id: string, fn: (t: typeof tx) => unknown) => fn(tx)),
    admin: {
      organization: { findUnique: vi.fn().mockResolvedValue({ settings: org.settings }) },
      integrationCredential: { findFirst: vi.fn().mockResolvedValue(credencial) },
    },
  };
  return { c: new ChargingController(prisma as never), tx };
}

const ctx: RequestContext = { userId: "u1", organizationId: "org1", roleCode: "owner", permissions: ["*"] };

async function errorDe(p: Promise<unknown>): Promise<BadRequestException> {
  try {
    await p;
  } catch (e) {
    return e as BadRequestException;
  }
  throw new Error("se esperaba un error y la llamada pasó");
}

describe("POST /charging/link sin el cobro listo", () => {
  it("Conversia apagado: 400 con el code y la pantalla de Conversia", async () => {
    const { c } = controladorCon({ brand: "conversia", settings: { charging: { enabled: false } } });
    const e = await errorDe(runWithContext(ctx, () => c.createLink({ amount: 5000, concept: "Reserva" })));
    expect(e).toBeInstanceOf(BadRequestException);
    const cuerpo = e.getResponse() as Record<string, unknown>;
    expect(cuerpo.code).toBe(CODIGO_COBRO_NO_LISTO);
    expect(cuerpo.statusCode).toBe(400);
    expect(String(cuerpo.message)).toContain("Caja → Cobrar a clientes");
  });

  it("Conversia encendido con Flow pero sin llaves: también lo dice con su pantalla", async () => {
    const { c } = controladorCon({ brand: "conversia", settings: { charging: { enabled: true, provider: "flow" } } });
    const cuerpo = (await errorDe(runWithContext(ctx, () => c.createLink({ amount: 5000, concept: "Reserva" })))).getResponse() as Record<string, unknown>;
    expect(cuerpo.code).toBe(CODIGO_COBRO_NO_LISTO);
    expect(String(cuerpo.message)).toMatch(/llaves de Flow/);
  });

  it("TuBot: mismo texto de siempre (y el code se suma sin quitar nada)", async () => {
    const { c } = controladorCon({ brand: "tubot", settings: { charging: { enabled: false } } });
    const cuerpo = (await errorDe(runWithContext(ctx, () => c.createLink({ amount: 5000, concept: "Reserva" })))).getResponse() as Record<string, unknown>;
    expect(cuerpo.message).toBe("El cobro no está configurado. Actívalo en Configuración → Cobros.");
    expect(cuerpo.error).toBe("Bad Request");
  });
});

describe("Convi sabe llevar al dueño a cobrar con link", () => {
  it("cobrar_clientes es una clave conocida que navega a la pantalla y la resalta", () => {
    expect(pasoConocido("cobrar_clientes")).toBe(true);
    expect(accionesParaPaso("cobrar_clientes", "/inicio")).toEqual([
      { type: "navigate", to: "/caja/cobrar" },
      { type: "highlight", target: "cobrar-clientes", text: expect.any(String) },
    ]);
  });

  it("acompanarPaso lo acepta y NO agrega botón de pago: las llaves las pega el dueño", async () => {
    const r = await runSetupTool({} as PrismaService, { organizationId: "org1", userId: "u1", route: "/inicio" } as SetupToolCtx, "acompanarPaso", { paso: "cobrar_clientes" });
    expect(r?.isError).toBeFalsy();
    expect(r?.actions?.map((a) => a.type)).toEqual(["navigate", "highlight"]);
  });

  it("la herramienta le cuenta al modelo que existe esa clave", () => {
    const acompanar = setupToolSpecs().read.find((s) => s.name === "acompanarPaso");
    expect(acompanar?.description).toContain("cobrar_clientes");
  });

  it("el prompt sabe que existe, la distingue de Cobros y no pide las llaves", () => {
    const svc = new AssistantService({} as never, {} as never);
    const prompt = (svc as unknown as { systemPrompt(c: unknown, o: boolean, r?: string): string }).systemPrompt(
      (svc as unknown as { minimalContext(): unknown }).minimalContext(),
      true,
      "/inicio",
    );
    const linea = prompt.split("\n").find((l) => l.includes("cobrar_clientes"));
    expect(linea, "falta la línea de cobrar a clientes en el prompt de Convi").toBeDefined();
    expect(linea).toMatch(/Caja → "Cobrar a clientes"/);
    expect(linea).toMatch(/NO es Cobros/);
    expect(linea).toMatch(/nunca las pides ni las guardas/);
  });
});
