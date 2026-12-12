import { describe, expect, it } from "vitest";
import { NotFoundException } from "@nestjs/common";
import { PublicController } from "../src/public/public.controller";

/**
 * /registro NO PIDE DOS VECES LO QUE YA SE ESCRIBIÓ EN /crear (recorrido QA, 12-dic-2026).
 *
 * `GET /public/crear/:token` devuelve el nombre del negocio, el correo y el rubro del borrador
 * para precargar el registro. Nada más del borrador (ni lo leído de la web del negocio, ni el
 * prompt armado) y 404 si venció o no existe.
 */
const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWx";
const MANANA = new Date(Date.now() + 86_400_000);
const AYER = new Date(Date.now() - 86_400_000);

function ctl(fila: Record<string, unknown> | null) {
  const pedidos: unknown[] = [];
  const prisma: any = {
    admin: {
      draftSession: {
        findUnique: async (args: unknown) => {
          pedidos.push(args);
          return fila;
        },
      },
    },
  };
  return { c: new PublicController(prisma, {} as any, {} as any, {} as any), pedidos };
}

const borrador = (extra: Record<string, unknown> = {}) => ({
  token: TOKEN,
  vertical: "barberia",
  businessName: "Barbería Don Pepe",
  email: "pepe@ejemplo.cl",
  website: "https://donpepe.cl",
  scrape: { servicios: ["corte"] },
  config: { verticalName: "Barbería", systemPrompt: "prompt interno que no sale" },
  messagesUsed: 3,
  status: "draft",
  expiresAt: MANANA,
  ...extra,
});

describe("GET /public/crear/:token", () => {
  it("devuelve negocio, correo y rubro para precargar el registro", async () => {
    const r = await ctl(borrador()).c.crearGet(TOKEN);
    expect(r).toMatchObject({ businessName: "Barbería Don Pepe", email: "pepe@ejemplo.cl", vertical: "barberia", materialized: false });
  });

  it("no expone lo leído de la web ni el prompt armado", async () => {
    const r = (await ctl(borrador()).c.crearGet(TOKEN)) as Record<string, unknown>;
    expect(Object.keys(r).sort()).toEqual(["businessName", "email", "materialized", "messagesLimit", "messagesUsed", "token", "vertical", "verticalName"]);
    expect(JSON.stringify(r)).not.toContain("prompt interno");
    expect(JSON.stringify(r)).not.toContain("donpepe.cl");
  });

  it("sin correo en el borrador (es opcional en /crear) → null", async () => {
    expect((await ctl(borrador({ email: null })).c.crearGet(TOKEN)).email).toBeNull();
  });

  it("vencido → 404", async () => {
    await expect(ctl(borrador({ expiresAt: AYER })).c.crearGet(TOKEN)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("inexistente → 404", async () => {
    await expect(ctl(null).c.crearGet(TOKEN)).rejects.toBeInstanceOf(NotFoundException);
  });

  it("un token con forma imposible ni siquiera consulta la base", async () => {
    const { c, pedidos } = ctl(borrador());
    await expect(c.crearGet("../../etc")).rejects.toBeInstanceOf(NotFoundException);
    expect(pedidos).toEqual([]);
  });
});
