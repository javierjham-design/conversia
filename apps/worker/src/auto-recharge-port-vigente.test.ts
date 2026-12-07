import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDbAutoRechargePort } from "./auto-recharge-port";

/**
 * La recarga AUTOMÁTICA tampoco cobra con el plan vencido (dueño, 7-dic-2026). Es el mismo
 * criterio que la pantalla (`planHabilitaRecarga`), probado contra la consulta real del puerto:
 * con el período vencido el asistente ya no responde, así que cobrarle una recarga sería
 * venderle créditos que no puede gastar.
 */

const db = { sub: null as null | { planId: string; status: string; periodEnd: Date | null } };

vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({
    subscription: { findFirst: async () => db.sub },
    plan: { findUnique: async () => ({ code: "conversia_creditos_base" }) },
    messagePackage: {
      findMany: async () => [
        { code: "conversia-rec-mensual", name: "Recarga Mensual", credits: 400, priceClp: 34_990, priceUsd: 0, planCode: "conversia_creditos_base", active: true, type: "credit" },
      ],
    },
  }),
  raiseException: async () => undefined,
  withTenant: async () => undefined,
}));
vi.mock("./notifications/queue", () => ({ enqueueNotification: async () => undefined }));

const en = (dias: number) => new Date(Date.now() + dias * 86_400_000);

describe("recargaDe (worker) — qué recarga cobraría la recarga automática", () => {
  beforeEach(() => {
    db.sub = null;
  });

  it("plan vigente → la recarga de su plan, a su precio", async () => {
    db.sub = { planId: "p1", status: "ACTIVE", periodEnd: en(10) };
    expect(await createDbAutoRechargePort().recargaDe("org")).toEqual({ code: "conversia-rec-mensual", credits: 400, priceClp: 34_990 });
  });

  it("EL DEFECTO: plan ACTIVE con el período vencido → nada que cobrar", async () => {
    db.sub = { planId: "p1", status: "ACTIVE", periodEnd: en(-2) };
    expect(await createDbAutoRechargePort().recargaDe("org")).toBeNull();
  });
});
