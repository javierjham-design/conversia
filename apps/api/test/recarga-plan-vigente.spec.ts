import { beforeEach, describe, expect, it, vi } from "vitest";
import { recargaDelPlan } from "../src/billing/recarga-del-plan";

/**
 * EL BOTÓN DE RECARGA SOLO CON EL PLAN CONTRATADO Y VIGENTE (dueño, 7-dic-2026).
 *
 * «Cuando se contrate el plan y esté habilitado, se le debe habilitar el botón de recarga con el
 * monto correspondiente a su plan: es donde tenemos la ganancia.» `recargaDelPlan` es la que
 * contesta en la pantalla (`GET /billing/wallet`), en la compra (`buy-package`) y en la
 * configuración de la recarga automática. Acá se prueba CONTRA LA CONSULTA, no contra el texto
 * del archivo: qué devuelve con cada estado de la suscripción.
 */

const db = {
  sub: null as null | { planId: string; status: string; periodEnd: Date | null },
};
const PLANES: Record<string, string> = { p_mensual: "conversia_creditos_base", p_trimestral: "conversia_creditos_trimestral", p_prueba: "conversia_creditos_trial" };
const FILAS = [
  { code: "conversia-rec-mensual", name: "Recarga Mensual", credits: 400, priceClp: 34_990, priceUsd: 0, planCode: "conversia_creditos_base", active: true, type: "credit" },
  { code: "conversia-rec-bimestral", name: "Recarga Bimestral", credits: 400, priceClp: 34_990, priceUsd: 0, planCode: "conversia_creditos_bimestral", active: true, type: "credit" },
  { code: "conversia-rec-trimestral", name: "Recarga Trimestral", credits: 400, priceClp: 24_990, priceUsd: 0, planCode: "conversia_creditos_trimestral", active: true, type: "credit" },
];

vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({
    subscription: { findFirst: async () => db.sub },
    plan: { findUnique: async ({ where }: { where: { id?: string; code?: string } }) => (where.id ? { code: PLANES[where.id] } : { name: "Trimestral" }) },
    messagePackage: { findMany: async () => FILAS },
  }),
}));

const en = (dias: number) => new Date(Date.now() + dias * 86_400_000);

describe("recargaDelPlan — qué recarga se le ofrece a cada cuenta", () => {
  beforeEach(() => {
    db.sub = null;
  });

  it("plan Mensual contratado y vigente → SU recarga, a $34.990", async () => {
    db.sub = { planId: "p_mensual", status: "ACTIVE", periodEnd: en(20) };
    const r = await recargaDelPlan("org");
    expect(r?.code).toBe("conversia-rec-mensual");
    expect(r?.priceClp).toBe(34_990);
    expect(r?.credits).toBe(400);
  });

  it("plan Trimestral contratado y vigente → SU recarga, a $24.990", async () => {
    db.sub = { planId: "p_trimestral", status: "ACTIVE", periodEnd: en(80) };
    expect((await recargaDelPlan("org"))?.priceClp).toBe(24_990);
  });

  it("en la prueba gratis → ninguna (lo que corresponde es contratar un plan)", async () => {
    db.sub = { planId: "p_prueba", status: "TRIALING", periodEnd: en(5) };
    expect(await recargaDelPlan("org")).toBeNull();
  });

  it("EL DEFECTO: plan Mensual ACTIVE con el período VENCIDO → ninguna (su asistente ya no responde)", async () => {
    db.sub = { planId: "p_mensual", status: "ACTIVE", periodEnd: en(-1) };
    expect(await recargaDelPlan("org")).toBeNull();
  });

  it("sin suscripción → ninguna", async () => {
    expect(await recargaDelPlan("org")).toBeNull();
  });
});
