import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";

/**
 * La página de pago de Flow no muestra datos internos (revisión del 4-dic-2026).
 *
 * Abriendo un pago real del plan Mensual en producción, Flow mostraba debajo del monto todo lo que
 * iba en `optional`: «pendingPurchaseToken: <64 caracteres>», «planCode: conversia_creditos_base»,
 * «expectedAmount: 34990», «interval: monthly». El token entero es la llave para reclamar un plan
 * pagado, y la orden se arma justamente para NO llevarlo (ver `ordenDeCompra`).
 *
 * Ahora el checkout público no manda `optional`, y el webhook encuentra la compra por la orden.
 */

vi.mock("@conversia/config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEnv: () => ({ API_URL: "https://api.prueba", WEB_URL_CONVERSIA: "https://conversia.prueba", WEB_URL: "https://tubot.prueba" }),
}));
vi.mock("../src/billing/recarga-del-plan", () => ({ recargaDeUnPlan: async () => null }));
const correos: Array<{ to: string; subject: string }> = [];
vi.mock("../src/common/email", () => ({ sendEmail: async (m: { to: string; subject: string }) => (correos.push(m), true) }));
vi.mock("../src/common/funnel-capi", () => ({ informarCompraSinCuenta: async () => undefined, informarHitoCapiApi: async () => undefined }));

import { compraPreviaDelPago, PREFIJO_ORDEN_PRECOMPRA } from "../src/public/compra-previa";
import { FlowPaymentProvider } from "../src/billing/payment-provider";
import { PublicController } from "../src/public/public.controller";
import { BillingController } from "../src/billing/billing.controller";

let pedidosAFlow: Array<Record<string, string>> = [];
beforeEach(() => {
  pedidosAFlow = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    pedidosAFlow.push(Object.fromEntries(new URLSearchParams(init.body)));
    return { json: async () => ({ url: "https://www.flow.cl/app/web/pay.php", token: "TOKENFLOW" }) };
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("el checkout público no manda nada visible a Flow", () => {
  const creadas: Array<Record<string, unknown>> = [];
  const controlador = new PublicController(
    {
      admin: {
        plan: { findFirst: async () => ({ code: "conversia_creditos_base", name: "Mensual", priceClp: 34990, periodDays: 30, features: {} }) },
        pendingPurchase: { create: async ({ data }: { data: Record<string, unknown> }) => (creadas.push(data), data) },
      },
    } as never,
    { custom: async () => ({ allowed: true }) } as never,
    { get: async () => ({ flow: { apiKey: "k", secretKey: "s", baseUrl: "https://www.flow.cl/api" } }) } as never,
    {} as never,
  );
  const req = { headers: { origin: "https://conversia.prueba" }, ip: "10.0.0.1", socket: {} } as unknown as Request;

  it("EL DEFECTO: el pago se crea SIN `optional` (ni token, ni plan, ni monto a la vista)", async () => {
    const r = await controlador.checkoutPublico({ planCode: "conversia_creditos_base", email: "Ana@Gmail.com" }, req);
    expect(pedidosAFlow).toHaveLength(1);
    expect(pedidosAFlow[0]).not.toHaveProperty("optional");
    expect(pedidosAFlow[0]!.amount).toBe("34990");
    // Lo que Flow pinta (asunto, orden, optional) no lleva el token. Solo viaja en la URL de
    // retorno, que es por donde el comprador vuelve a crear su cuenta y que la página no muestra.
    const { urlReturn, ...loQueSeVe } = pedidosAFlow[0]!;
    expect(JSON.stringify(loQueSeVe)).not.toContain(r.token);
    expect(urlReturn).toContain(r.token);
    // Y la orden que permite encontrarla queda guardada.
    expect(String(creadas.at(-1)!.commerceOrder).startsWith(PREFIJO_ORDEN_PRECOMPRA)).toBe(true);
    expect(pedidosAFlow[0]!.commerceOrder).toBe(creadas.at(-1)!.commerceOrder);
  });
});

describe("los demás pagos de Flow siguen llevando sus datos", () => {
  it("un pago de tenant manda `optional` como siempre (el webhook lo necesita)", async () => {
    const flow = new FlowPaymentProvider("k", "s", "https://www.flow.cl/api");
    await flow.createCheckout({ organizationId: "org_1", planCode: "p", amount: 1000, currency: "CLP", successUrl: "https://x/ok", cancelUrl: "https://x/no" });
    expect(JSON.parse(pedidosAFlow[0]!.optional!)).toMatchObject({ organizationId: "org_1", planCode: "p", expectedAmount: 1000 });
  });
});

describe("compraPreviaDelPago — cómo reconoce el webhook una compra sin cuenta", () => {
  const fila = { token: "t".repeat(64), planCode: "conversia_creditos_base", amountClp: 34990 };

  it("orden NUEVA (sin optional): la encuentra por la orden y el monto esperado sale de la base", async () => {
    const pedidas: string[] = [];
    const r = await compraPreviaDelPago({}, "pre-abc-1", async (o) => (pedidas.push(o), fila));
    expect(pedidas).toEqual(["pre-abc-1"]);
    expect(r).toEqual({ token: fila.token, planCode: "conversia_creditos_base", expectedAmount: 34990 });
  });

  it("orden VIEJA (token en el optional): sigue por el token, sin consultar la base", async () => {
    let consultas = 0;
    const r = await compraPreviaDelPago({ pendingPurchaseToken: "viejo", planCode: "x", expectedAmount: 100 }, "pre-viejo-1", async () => (consultas++, fila));
    expect(r).toEqual({ token: "viejo", planCode: "x", expectedAmount: 100 });
    expect(consultas).toBe(0);
  });

  it("un pago de tenant o una recarga no es compra previa (y no consulta nada)", async () => {
    let consultas = 0;
    const buscar = async () => (consultas++, fila);
    expect(await compraPreviaDelPago({ organizationId: "o", planCode: "p" } as never, "tubot-org-123", buscar)).toBeNull();
    expect(await compraPreviaDelPago(null, "rec-org-123", buscar)).toBeNull();
    expect(consultas).toBe(0);
  });

  it("una orden `pre-` pagada que no está en la base: null, y lo GRITA en el log", async () => {
    const errores: string[] = [];
    const espia = vi.spyOn(console, "error").mockImplementation((m: string) => void errores.push(String(m)));
    expect(await compraPreviaDelPago({}, "pre-fantasma-1", async () => null)).toBeNull();
    espia.mockRestore();
    expect(errores.join("\n")).toMatch(/pre-fantasma-1.*NO está en la base/);
  });
});

describe("el webhook de Flow marca PAGADA una compra nueva que no trae `optional`", () => {
  // Lo que se protege acá es el webhook DE VERDAD, no su texto: si vuelve a exigir `optional`
  // para entrar, una compra nueva queda pagada en Flow y PENDING en la base, y nadie recibe su
  // enlace para crear la cuenta.
  const fila = { token: "t".repeat(64), planCode: "conversia_creditos_base", amountClp: 34990 };
  const crear = (estado: Record<string, unknown>) => {
    const marcadas: Array<Record<string, unknown>> = [];
    const prisma = {
      admin: {
        webhookEvent: { create: async () => ({}), deleteMany: async () => ({}) },
        pendingPurchase: {
          findUnique: async ({ where }: { where: Record<string, string> }) =>
            where.commerceOrder === "pre-abc-1" || where.token === fila.token
              ? { ...fila, email: "ana@gmail.com", phone: null, commerceOrder: "pre-abc-1", ctwaClid: null, vertical: null, fbclid: null, fbc: null }
              : null,
          updateMany: async (q: Record<string, unknown>) => (marcadas.push(q), { count: 1 }),
        },
        plan: { findUnique: async () => ({ name: "Mensual" }) },
      },
    };
    vi.stubGlobal("fetch", async () => ({ json: async () => estado }));
    const c = new BillingController(prisma as never, { get: async () => ({ flow: { apiKey: "k", secretKey: "s", baseUrl: "https://www.flow.cl/api" } }) } as never, {} as never);
    return { c, marcadas };
  };

  it("EL DEFECTO: pagada, sin optional → la compra queda PAID y le llega el enlace", async () => {
    correos.length = 0;
    const { c, marcadas } = crear({ status: 2, commerceOrder: "pre-abc-1", amount: 34990, optional: null });
    await c.flowWebhook({ token: "TOKENFLOW" });
    expect(marcadas).toHaveLength(1);
    expect(marcadas[0]).toMatchObject({ where: { token: fila.token, status: "PENDING" }, data: { status: "PAID" } });
    expect(correos.map((m) => m.to)).toEqual(["ana@gmail.com"]);
  });

  it("si el monto no calza con el de la BASE, no la marca pagada (queda para devolver)", async () => {
    const { c, marcadas } = crear({ status: 2, commerceOrder: "pre-abc-1", amount: 990, optional: null });
    const r = await c.flowWebhook({ token: "TOKENFLOW" });
    expect(r).toMatchObject({ rejected: "amount_mismatch" });
    expect(marcadas).toEqual([expect.objectContaining({ data: { status: "REFUND_REQUESTED" } })]);
  });

  it("todavía no pagada (status 1): no toca nada", async () => {
    const { c, marcadas } = crear({ status: 1, commerceOrder: "pre-abc-1", amount: 34990, optional: null });
    await c.flowWebhook({ token: "TOKENFLOW" });
    expect(marcadas).toEqual([]);
  });
});
