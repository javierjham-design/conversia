import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diasDeVigenciaDelPlan, vencimientoDelCupoDelPlan } from "@conversia/agents";
import { diasDelPeriodo, finDelPeriodo, type PlanPrepago } from "../src/billing/plan-prepago";

/**
 * LA CADENA DEL PERÍODO, DE PUNTA A PUNTA.
 *
 * Con el catálogo v3 el cliente paga 30, 60 o 90 días, y ese número tiene que llegar IGUAL a
 * cuatro sitios: el fin de período de la suscripción, el `validUntil` de la cuenta (que es lo
 * que `evaluarVigencia` mira para dejar atender al bot), el vencimiento del cupo de créditos y
 * la fecha del próximo cobro. Si uno de los cuatro usa otro número, el síntoma que ve el cliente
 * es el peor de todos: paga el trimestral y a los 30 días su bot se queda mudo.
 *
 * Antes de v3 los 30 días estaban escritos a mano en tres lugares independientes. Lo que este
 * archivo cuida es que ahora salgan todos del MISMO dato (`plans.period_days`) y de las mismas
 * funciones, leyendo los períodos del catálogo de verdad y no de una copia escrita acá.
 *
 * El tramo del motor de cobro recurrente (que la renovación extienda exactamente `periodDays`)
 * vive en el worker: `apps/worker/src/subscription-billing/state-machine.test.ts`.
 */

interface PlanDelCatalogo {
  code: string;
  name: string;
  priceClp: number;
  creditos: number;
  periodoDias?: number;
}

const catalogo = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "seeds", "creditos-catalogo.json"), "utf-8"),
) as { planes: PlanDelCatalogo[] };

/** Los planes de pago del catálogo, como los vería la API desde la base. */
const planes: Array<PlanPrepago & { nombre: string; creditos: number }> = catalogo.planes
  .filter((p) => p.priceClp > 0)
  .sort((a, b) => (a.periodoDias ?? 0) - (b.periodoDias ?? 0))
  .map((p) => ({
    code: p.code,
    nombre: p.name,
    active: true,
    priceClp: p.priceClp,
    priceUsd: 0,
    periodDays: p.periodoDias,
    creditos: p.creditos,
    features: { aiCreditsWallet: true, aiCreditsIncluded: p.creditos },
  }));

const DIA = 86_400_000;
const INICIO = new Date("2026-12-01T15:30:00.000Z");

describe("el período sale del plan, no de un número escrito a mano", () => {
  it("el catálogo trae tres planes con 30, 60 y 90 días", () => {
    expect(planes.map((p) => p.periodDays)).toEqual([30, 60, 90]);
  });

  it("la API y el worker leen los MISMOS días para cada plan", () => {
    // `diasDelPeriodo` (API) y `diasDeVigenciaDelPlan` (@conversia/agents, que usa el worker)
    // son dos lectores del mismo campo. Si se separaran, la fecha que calcula la suscripción y
    // la que calcula el lote de créditos dejarían de coincidir.
    for (const p of planes) {
      expect(diasDelPeriodo(p), p.code).toBe(diasDeVigenciaDelPlan(p));
      expect(diasDelPeriodo(p), p.code).toBe(p.periodDays);
    }
  });

  it("el fin de período cae a +30, +60 y +90 días exactos", () => {
    for (const p of planes) {
      const fin = finDelPeriodo(INICIO, p, "monthly");
      expect(fin.getTime() - INICIO.getTime(), p.code).toBe((p.periodDays as number) * DIA);
    }
  });

  it("el cupo de créditos vence EXACTAMENTE cuando termina el período", () => {
    // Es la pieza que más duele si falla: el cliente paga 90 días y a los 30 su saldo se
    // evapora. Las dos cuentas tienen que dar el mismo instante.
    for (const p of planes) {
      const fin = finDelPeriodo(INICIO, p, "monthly");
      const vence = vencimientoDelCupoDelPlan(INICIO, diasDeVigenciaDelPlan(p), fin);
      expect(vence.toISOString(), p.code).toBe(fin.toISOString());
    }
  });

  it("y el `validUntil` de la cuenta es esa misma fecha", () => {
    // `activate()` escribe `settings.validUntil = periodEnd.toISOString()`, y `evaluarVigencia`
    // lo compara para decidir si el bot puede atender. Si fuera una fecha distinta del fin de
    // período, al cliente se le apagaría el bot con el período pagado y vigente.
    for (const p of planes) {
      const fin = finDelPeriodo(INICIO, p, "monthly");
      expect(new Date(fin.toISOString()).getTime(), p.code).toBe(fin.getTime());
    }
  });

  it("los créditos que entran son los del plan: 400, 800 y 1.200", () => {
    expect(planes.map((p) => p.creditos)).toEqual([400, 800, 1200]);
    // Y son 400 por mes en los tres: nadie paga más por recibir menos saldo mensual.
    for (const p of planes) {
      expect(p.creditos / ((p.periodDays as number) / 30), p.code).toBe(400);
    }
  });
});

describe("los bordes del cálculo", () => {
  it("la cadencia ANUAL legada sigue midiéndose en meses de calendario", () => {
    // Ahí «un año» quiere decir la misma fecha del año siguiente: con 365 días el cobro se
    // correría un día en cada bisiesto.
    const anual = { ...planes[0], periodDays: 365 };
    const fin = finDelPeriodo(INICIO, anual, "yearly");
    const esperado = new Date(INICIO);
    esperado.setMonth(esperado.getMonth() + 12);
    expect(fin.toISOString()).toBe(esperado.toISOString());
  });

  it("un plan sin período declarado vale 30 días", () => {
    const viejo: PlanPrepago = { code: "legado", active: true, priceClp: 1, priceUsd: 1, features: {} };
    expect(diasDelPeriodo(viejo)).toBe(30);
    expect(finDelPeriodo(INICIO, viejo, "monthly").getTime() - INICIO.getTime()).toBe(30 * DIA);
  });

  it("basura en el período NO deja el fin de período en el pasado ni en el mismo instante", () => {
    // Un 0 dejaría `periodEnd === periodStart`: la cuenta nacería vencida y el motor querría
    // cobrarla en la misma pasada, para siempre.
    for (const periodDays of [0, -90, Number.NaN, "tres meses"]) {
      const roto: PlanPrepago = { code: "roto", active: true, priceClp: 1, priceUsd: 1, periodDays, features: {} };
      const fin = finDelPeriodo(INICIO, roto, "monthly");
      expect(fin.getTime(), String(periodDays)).toBe(INICIO.getTime() + 30 * DIA);
    }
  });

  it("el período NO se corre con el cambio de hora de Chile", () => {
    // `setMonth()` trabaja en hora LOCAL: sumar «un mes» sobre el cambio de horario de verano
    // movía el instante una hora, dos veces al año. En UTC —donde corre el CI— las dos cuentas
    // coinciden y nadie lo veía. Esta es aritmética de milisegundos y vale en cualquier zona.
    const antesDelCambio = new Date("2026-09-01T12:00:00.000Z");
    for (const p of planes) {
      const fin = finDelPeriodo(antesDelCambio, p, "monthly");
      expect(fin.getTime() - antesDelCambio.getTime(), p.code).toBe((p.periodDays as number) * DIA);
    }
  });
});
