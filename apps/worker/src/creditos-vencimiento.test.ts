import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Guardián: el cupo del plan no se vence en silencio.
 *
 * Desde el 30-nov-2026 lo incluido en el plan **vence a los 30 días** y no se acumula. Sin un
 * aviso, esa regla es una resta invisible: el cliente ve caer su saldo sin haber consumido nada
 * y concluye que le desaparecieron los créditos.
 *
 * Y de paso cierra un agujero más viejo: `expireConversationLots` existía desde la serie V2 y
 * **no la llamaba nadie**. El saldo ya excluía los lotes vencidos por fecha (nadie pagó de más),
 * pero el libro no registraba el vencimiento — y la auditoría compara el libro contra la
 * realidad.
 */

/** Redis de mentira: solo SET con NX/EX, que es lo único que usa el módulo. */
const almacen = new Map<string, string>();
vi.mock("ioredis", () => ({
  default: class {
    async set(key: string, val: string, ..._resto: unknown[]) {
      if (almacen.has(key)) return null;
      almacen.set(key, val);
      return "OK";
    }
  },
}));

type Lote = { organizationId: string; remaining: number; expiresAt: Date | null };
let lotes: Lote[] = [];
vi.mock("@conversia/database", () => ({
  getAdminPrisma: () => ({
    conversationCreditLot: {
      findMany: async ({ where }: { where: { expiresAt: { gt: Date; lt: Date } } }) =>
        lotes.filter((l) => l.remaining > 0 && l.expiresAt && l.expiresAt > where.expiresAt.gt && l.expiresAt < where.expiresAt.lt),
    },
  }),
}));

vi.mock("@conversia/config", () => ({ getEnv: () => ({ REDIS_URL: "redis://x" }) }));

const avisos: Array<{ eventKey: string; organizationId: string; data: Record<string, unknown> }> = [];
vi.mock("./notifications/queue", () => ({
  enqueueNotification: async (n: { eventKey: string; organizationId: string; data: Record<string, unknown> }) => {
    avisos.push(n);
  },
}));

/** El barrido de verdad pone `remaining = 0`: así se nota si se corre ANTES de avisar. */
const barridos: number[] = [];
vi.mock("./conversation-credits", () => ({
  expireConversationLots: async () => {
    let n = 0;
    for (const l of lotes) {
      n += l.remaining;
      l.remaining = 0;
    }
    barridos.push(n);
    return n;
  },
}));

import { avisarCreditosPorVencer, tickDeVencimientos } from "./creditos-vencimiento";

const AHORA = new Date("2026-12-01T10:00:00.000Z");
const enDias = (n: number) => new Date(AHORA.getTime() + n * 86_400_000);

describe("Aviso de créditos por vencer", () => {
  beforeEach(() => {
    almacen.clear();
    avisos.length = 0;
    barridos.length = 0;
    lotes = [];
  });

  it("avisa con los créditos, los días que faltan y la fecha", async () => {
    lotes = [{ organizationId: "org-1", remaining: 180, expiresAt: enDias(3) }];
    expect(await avisarCreditosPorVencer(AHORA)).toBe(1);
    expect(avisos).toHaveLength(1);
    expect(avisos[0].eventKey).toBe("credits.expiring");
    expect(avisos[0].organizationId).toBe("org-1");
    expect(avisos[0].data).toEqual({ credits: 180, dias: 3, fecha: "2026-12-04" });
  });

  it("no repite el aviso del mismo vencimiento aunque el ciclo corra cada 6 h", async () => {
    lotes = [{ organizationId: "org-1", remaining: 180, expiresAt: enDias(3) }];
    await avisarCreditosPorVencer(AHORA);
    await avisarCreditosPorVencer(new Date(AHORA.getTime() + 6 * 3600_000));
    await avisarCreditosPorVencer(new Date(AHORA.getTime() + 12 * 3600_000));
    expect(avisos).toHaveLength(1);
  });

  it("el mes siguiente, con otra fecha de vencimiento, SÍ vuelve a avisar", async () => {
    // La marca lleva la fecha, así que no hace falta borrar nada para que el mes que viene avise.
    lotes = [{ organizationId: "org-1", remaining: 180, expiresAt: enDias(3) }];
    await avisarCreditosPorVencer(AHORA);
    lotes = [{ organizationId: "org-1", remaining: 300, expiresAt: enDias(33) }];
    const mesSiguiente = new Date(AHORA.getTime() + 30 * 86_400_000);
    await avisarCreditosPorVencer(mesSiguiente);
    expect(avisos.map((a) => a.data.credits)).toEqual([180, 300]);
  });

  it("suma los lotes de la org y dice la fecha MÁS PRÓXIMA", async () => {
    lotes = [
      { organizationId: "org-1", remaining: 50, expiresAt: enDias(5) },
      { organizationId: "org-1", remaining: 120, expiresAt: enDias(2) },
    ];
    await avisarCreditosPorVencer(AHORA);
    expect(avisos[0].data).toEqual({ credits: 170, dias: 2, fecha: "2026-12-03" });
  });

  it("no avisa de lo que vence LEJOS (fuera de la ventana) ni de lotes vacíos", async () => {
    lotes = [
      { organizationId: "org-1", remaining: 300, expiresAt: enDias(25) }, // lejos
      { organizationId: "org-2", remaining: 0, expiresAt: enDias(2) }, // vacío
      { organizationId: "org-3", remaining: 10, expiresAt: null }, // no vence nunca
    ];
    expect(await avisarCreditosPorVencer(AHORA)).toBe(0);
    expect(avisos).toEqual([]);
  });

  it("redondea los días HACIA ARRIBA: nunca dice «vence en 0 días»", async () => {
    lotes = [{ organizationId: "org-1", remaining: 5, expiresAt: new Date(AHORA.getTime() + 3 * 3600_000) }];
    await avisarCreditosPorVencer(AHORA);
    expect(avisos[0].data.dias).toBe(1);
  });

  it("el ciclo AVISA antes de barrer (al revés, el aviso no encontraría nada)", async () => {
    // El barrido pone `remaining = 0`. Si corriera primero, el aviso contaría 0 créditos y el
    // cliente se enteraría de su vencimiento… después de que ocurriera.
    lotes = [{ organizationId: "org-1", remaining: 180, expiresAt: enDias(3) }];
    const r = await tickDeVencimientos(AHORA);
    expect(r.avisadas).toBe(1);
    expect(avisos[0].data.credits).toBe(180);
    expect(barridos).toEqual([180]);
  });
});
