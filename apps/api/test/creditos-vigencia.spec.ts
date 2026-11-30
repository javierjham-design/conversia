import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  COMPRA_MESES_DE_VIGENCIA,
  DIAS_PARA_VENCER_PRONTO,
  PLAN_DIAS_DE_VIGENCIA,
  horizonteDeVencimiento,
  vencimientoDeLoComprado,
  vencimientoDelCupoDelPlan,
} from "@conversia/agents";

/**
 * Guardián de la vigencia de los créditos.
 *
 * La regla (decisión del dueño, 30-nov-2026): **lo que viene incluido en el plan dura 30 días
 * desde que se acreditó**. Antes rodaba dos meses, o sea que lo no usado se sumaba al mes
 * siguiente. Lo COMPRADO sigue durando 12 meses.
 *
 * Lo que vigila esta prueba no es el número por el número, son las tres cosas que hacen que la
 * regla no le quite nada al cliente ni se vuelva invisible:
 *
 *   1. Que el cupo del plan caduque ANTES que una recarga comprada (si fuera al revés, el
 *      cliente perdería lo que pagó aparte por tener saldo del plan sin usar).
 *   2. Que el aviso de «vence pronto» tenga un horizonte MÁS CORTO que la vigencia del plan.
 *      Con un horizonte de un mes, todo vencería «pronto» siempre y el aviso no diría nada.
 *   3. Que la API y el worker usen la MISMA definición. Es el patrón que ya mordió con el tope
 *      de recargas: escrito a mano en los dos lados, se cambia uno y el otro sigue con el valor
 *      viejo — el cliente ve una fecha en la pantalla y otra en el cobro, sin un error que lo
 *      explique.
 */

const raiz = join(__dirname, "..", "..", "..");
const leer = (p: string) => readFileSync(join(raiz, p), "utf8").replace(/\r\n/g, "\n");

describe("Vigencia de los créditos", () => {
  it("el cupo del plan dura 30 días y lo comprado 12 meses", () => {
    expect(PLAN_DIAS_DE_VIGENCIA).toBe(30);
    expect(COMPRA_MESES_DE_VIGENCIA).toBe(12);

    const inicio = new Date("2026-11-30T00:00:00.000Z");
    expect(vencimientoDelCupoDelPlan(inicio).toISOString()).toBe("2026-12-30T00:00:00.000Z");
    expect(vencimientoDeLoComprado(inicio).toISOString()).toBe("2027-11-30T00:00:00.000Z");
  });

  it("el cupo del plan caduca ANTES que una recarga comprada", () => {
    // Si se invirtiera, el consumo (que gasta primero lo que vence antes) se comería las
    // recargas y dejaría morir el cupo del plan: el cliente perdería lo que pagó aparte.
    const ahora = new Date("2026-11-30T12:00:00.000Z");
    expect(vencimientoDelCupoDelPlan(ahora).getTime()).toBeLessThan(vencimientoDeLoComprado(ahora).getTime());
  });

  it("«vence pronto» mira una ventana MÁS CORTA que la vigencia del plan", () => {
    // Con un horizonte igual o mayor, el aviso mostraría SIEMPRE el saldo entero.
    expect(DIAS_PARA_VENCER_PRONTO).toBeLessThan(PLAN_DIAS_DE_VIGENCIA);
    expect(DIAS_PARA_VENCER_PRONTO).toBeGreaterThan(0);
    const ahora = new Date("2026-11-30T12:00:00.000Z");
    expect(horizonteDeVencimiento(ahora).toISOString()).toBe("2026-12-07T12:00:00.000Z");
  });

  it("la API y el worker usan la MISMA definición, no una copia a mano", () => {
    const api = leer("apps/api/src/billing/billing.controller.ts");
    const worker = leer("apps/worker/src/conversation-credits.ts");

    for (const [nombre, src] of [
      ["la API", api],
      ["el worker", worker],
    ] as const) {
      expect(src, `${nombre} dejó de usar horizonteDeVencimiento para la ventana de «vence pronto»`).toContain("horizonteDeVencimiento(now)");
      // El cálculo viejo: hasta el día 1 del mes siguiente del CALENDARIO. Con el cupo
      // venciendo a los 30 días del inicio del período (que es el día que contrató, no el 1),
      // esa ventana informaba CERO con todo el saldo a punto de caducar.
      expect(src, `${nombre} volvió a calcular la ventana por mes del calendario`).not.toMatch(/getUTCMonth\(\)\s*\+\s*1,\s*1\)\);?\s*\n[^\n]*expiresAt/);
    }

    expect(worker, "la acreditación del plan dejó de usar vencimientoDelCupoDelPlan").toContain("expiresAt: vencimientoDelCupoDelPlan(periodStart)");
  });
});
