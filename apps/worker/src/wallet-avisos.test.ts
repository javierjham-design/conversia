import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Guardián: cuando se agota la bolsa de mensajes, alguien se entera — y se entera CADA VEZ.
 *
 * Lo que pasó en producción (comprobado el 30-nov-2026): el 22 de noviembre, entre las
 * 15:00 y las 21:00, la bolsa de plantillas de `digital-dent-6ww8` llegó a cero y
 * **46 envíos quedaron bloqueados**. En toda la historia de esa cuenta no existe ni un
 * aviso `wallet.*`. O sea: a la clínica dejaron de salirle los recordatorios durante seis
 * horas y el sistema no se lo dijo a nadie. Se recargó cuatro días después, a mano.
 *
 * La causa de que el aviso pueda enmudecer: la marca anti-repetición se guarda 40 días y su
 * clave lleva el `periodStart` de la bolsa, que NO cambia cuando el cliente compra un
 * paquete a mitad de período. Así la supresión sobrevive a su motivo. Y la segunda vez es
 * justo la que duele: el cliente ya pagó para que no pasara.
 */

/** Redis de mentira: solo lo que usa `wallet.ts` — SET con NX/EX y DEL. */
const almacen = new Map<string, string>();
vi.mock("ioredis", () => ({
  default: class {
    async set(key: string, val: string, ..._resto: unknown[]) {
      // `wallet.ts` llama siempre con "NX": solo escribe si no estaba.
      if (almacen.has(key)) return null;
      almacen.set(key, val);
      return "OK";
    }
    async del(...keys: string[]) {
      let n = 0;
      for (const k of keys) if (almacen.delete(k)) n++;
      return n;
    }
  },
}));

let bolsa = { includedPerPeriod: 1500, periodStart: new Date("2026-11-26T14:01:05.237Z") };
vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({ messageWallet: { findUnique: async () => bolsa } }),
}));

vi.mock("@conversia/config", () => ({
  getEnv: () => ({ REDIS_URL: "redis://x", OPS_ALERT_WEBHOOK_URL: "" }),
}));

const avisados: Array<{ eventKey: string; organizationId: string }> = [];
vi.mock("./notifications/queue", () => ({
  enqueueNotification: async (n: { eventKey: string; organizationId: string }) => {
    avisados.push({ eventKey: n.eventKey, organizationId: n.organizationId });
  },
}));

// El import va DESPUÉS de los `vi.mock` a propósito, como en `debit-fail-closed.test.ts`:
// vitest iza las llamadas a `vi.mock`, así que el módulo se carga con los dobles puestos.
import { notifyWalletThresholds } from "./wallet";

const ORG = "org-dental";
const claves = () => [...almacen.keys()].filter((k) => k.startsWith("wallet:alerted:"));

describe("Avisos de la bolsa de mensajes", () => {
  beforeEach(() => {
    almacen.clear();
    avisados.length = 0;
    bolsa = { includedPerPeriod: 1500, periodStart: new Date("2026-11-26T14:01:05.237Z") };
  });

  it("al llegar a cero avisa `wallet.empty`", async () => {
    await notifyWalletThresholds(ORG, 0);
    expect(avisados.map((a) => a.eventKey)).toEqual(["wallet.empty"]);
    expect(avisados[0].organizationId).toBe(ORG);
  });

  it("no repite el aviso con cada envío bloqueado (fueron 46 seguidos)", async () => {
    for (let i = 0; i < 46; i++) await notifyWalletThresholds(ORG, 0);
    expect(avisados).toHaveLength(1);
  });

  it("tras RECARGAR, el siguiente apagón del MISMO período vuelve a avisar", async () => {
    // 1) Se agota y avisa.
    await notifyWalletThresholds(ORG, 0);
    expect(avisados).toHaveLength(1);

    // 2) El cliente compra un paquete: la bolsa vuelve a estar sana. El `periodStart` NO
    //    cambia —comprar un paquete no renueva el período—, que es la trampa.
    await notifyWalletThresholds(ORG, 102_308);
    expect(avisados).toHaveLength(1); // estar sano no se avisa
    expect(claves(), "una bolsa sana no puede dejar marcas de aviso puestas").toEqual([]);

    // 3) Se vuelve a agotar: ESTO es lo que antes pasaba en silencio.
    await notifyWalletThresholds(ORG, 0);
    expect(avisados.map((a) => a.eventKey)).toEqual(["wallet.empty", "wallet.empty"]);
  });

  it("por debajo del 20 % avisa `wallet.low`, y una sola vez", async () => {
    await notifyWalletThresholds(ORG, 200); // 200/1500 = 13 %
    await notifyWalletThresholds(ORG, 150);
    expect(avisados.map((a) => a.eventKey)).toEqual(["wallet.low"]);
  });

  it("una bolsa sana no avisa nada", async () => {
    await notifyWalletThresholds(ORG, 1200); // 80 %
    expect(avisados).toEqual([]);
  });

  it("sin cupo de plan (`includedPerPeriod` 0) no se inventa un aviso", async () => {
    bolsa = { includedPerPeriod: 0, periodStart: new Date("2026-11-26T00:00:00.000Z") };
    await notifyWalletThresholds(ORG, 0);
    expect(avisados).toEqual([]);
  });
});
