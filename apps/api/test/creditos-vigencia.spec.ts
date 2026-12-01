import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  COMPRA_MESES_DE_VIGENCIA,
  DIAS_PARA_VENCER_PRONTO,
  PLAN_DIAS_DE_VIGENCIA,
  diasDeVigenciaDelPlan,
  horizonteDeVencimiento,
  vencimientoDeLoComprado,
  vencimientoDelCupoDelPlan,
} from "@conversia/agents";

/**
 * Guardián de la vigencia de los créditos.
 *
 * La regla (decisión del dueño, 30-nov-2026): **lo que viene incluido en el plan dura lo que
 * dura el período que se pagó** — 30, 60 o 90 días según el plan, y la fecha exacta es el
 * `periodEnd` de la suscripción. Antes rodaba dos meses, o sea que lo no usado se sumaba al mes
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

  it("el cupo dura LO QUE DURA EL PERÍODO: 30, 60 o 90 días", () => {
    const inicio = new Date("2026-12-01T00:00:00.000Z");
    const dia = 86_400_000;
    for (const dias of [30, 60, 90]) {
      const vence = vencimientoDelCupoDelPlan(inicio, dias);
      expect(vence.getTime() - inicio.getTime(), `${dias} días`).toBe(dias * dia);
    }
  });

  it("con `periodEnd` vence EXACTAMENTE ahí: ni un hueco ni un solape", () => {
    // Es el cierre del borde del mes largo. Con «inicio + 30 días» sobre un mes de 31, el cupo
    // vencía un día antes de que entrara el siguiente; y con un trimestral habría vencido a los
    // 30 de los 90 que el cliente pagó.
    const inicio = new Date("2026-12-01T00:00:00.000Z"); // diciembre tiene 31
    const fin = new Date("2027-01-01T00:00:00.000Z");
    expect(vencimientoDelCupoDelPlan(inicio, 30, fin).toISOString()).toBe(fin.toISOString());
    // Sin anclar, el hueco de un día existía y era real:
    expect(fin.getTime() - vencimientoDelCupoDelPlan(inicio, 30).getTime()).toBe(86_400_000);
  });

  it("un `periodEnd` incoherente se IGNORA: un lote no puede nacer vencido", () => {
    // Un dato viejo o un período ya cerrado haría nacer el lote vencido, o sea acreditar 1.200
    // créditos que nadie puede gastar. Ante un dato que no se sostiene, los días del plan.
    const inicio = new Date("2026-12-01T00:00:00.000Z");
    const antes = new Date("2026-11-01T00:00:00.000Z");
    expect(vencimientoDelCupoDelPlan(inicio, 90, antes).getTime()).toBe(inicio.getTime() + 90 * 86_400_000);
    expect(vencimientoDelCupoDelPlan(inicio, 90, inicio).getTime()).toBe(inicio.getTime() + 90 * 86_400_000);
    expect(vencimientoDelCupoDelPlan(inicio, 90, null).getTime()).toBe(inicio.getTime() + 90 * 86_400_000);
  });

  it("un plan sin período declarado vale 30 días, como antes de v3", () => {
    expect(diasDeVigenciaDelPlan({ periodDays: 90 })).toBe(90);
    expect(diasDeVigenciaDelPlan({})).toBe(PLAN_DIAS_DE_VIGENCIA);
    expect(diasDeVigenciaDelPlan(null)).toBe(PLAN_DIAS_DE_VIGENCIA);
    expect(diasDeVigenciaDelPlan(undefined)).toBe(PLAN_DIAS_DE_VIGENCIA);
    // Basura en la columna no puede dar un período de 0 días (un lote nacido vencido) ni
    // negativo (una fecha en el pasado).
    expect(diasDeVigenciaDelPlan({ periodDays: 0 })).toBe(PLAN_DIAS_DE_VIGENCIA);
    expect(diasDeVigenciaDelPlan({ periodDays: -5 })).toBe(PLAN_DIAS_DE_VIGENCIA);
    expect(diasDeVigenciaDelPlan({ periodDays: "no es un número" })).toBe(PLAN_DIAS_DE_VIGENCIA);
  });

  it("el cupo NO se corre con el cambio de hora de Chile", () => {
    // Encontrado el 30-nov-2026 al medir el período en días: `setMonth()` trabaja en hora
    // LOCAL, así que sumar «un mes» sobre el cambio de horario de verano movía el instante una
    // hora. En UTC —donde corre el CI— las dos cuentas coinciden y nadie lo veía; en Chile, que
    // es donde está el negocio, el ancla de cobro se corría dos veces al año.
    //
    // Esta cuenta es aritmética de milisegundos, así que vale en cualquier zona horaria: es la
    // forma de que la prueba no dependa de la hora de la máquina que la corre.
    const antesDelCambio = new Date("2026-09-01T12:00:00.000Z");
    const vence = vencimientoDelCupoDelPlan(antesDelCambio, 30);
    expect(vence.getTime() - antesDelCambio.getTime()).toBe(30 * 86_400_000);
    expect(vence.toISOString()).toBe("2026-10-01T12:00:00.000Z");
    // Con `setMonth` habría dado 11:00 en `America/Santiago`. Lo dejamos escrito como el
    // contraste, sin depender de la zona de quien corra la prueba:
    const conMeses = new Date(antesDelCambio);
    conMeses.setMonth(conMeses.getMonth() + 1);
    const seCorrio = conMeses.getTime() !== vence.getTime();
    expect(
      seCorrio ? conMeses.getTime() - vence.getTime() : 0,
      "en una zona con horario de verano, sumar meses corre el instante; sumar días no",
    ).toBeLessThanOrEqual(0);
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

    // El cupo del plan lo calcula la función compartida, ANCLADO al fin del período. Se
    // comprueba la intención y no la forma exacta de la llamada: la línea cambió de forma al
    // pasar los días y el `periodEnd`, y un guardián que exige una cadena literal se cae con
    // cada refactor honesto en vez de con los defectos.
    expect(worker, "la acreditación del plan dejó de usar vencimientoDelCupoDelPlan").toContain(
      "vencimientoDelCupoDelPlan(periodStart",
    );
    expect(worker, "el cupo del plan dejó de anclarse al fin del período de la suscripción").toContain("sub.periodEnd");
    expect(worker, "el worker dejó de leer el período del plan").toContain("diasDeVigenciaDelPlan(");

    // Las compras también salen del módulo compartido, en los DOS lados.
    for (const [nombre, src] of [
      ["la API", api],
      ["el worker", worker],
    ] as const) {
      expect(src, `${nombre} volvió a escribir a mano los 12 meses de lo comprado`).toContain("vencimientoDeLoComprado(");
    }

    // Y no vuelve a aparecer una suma de meses propia en el worker de créditos: tenía una, y
    // dos definiciones de «sumar doce meses» difieren justo en el borde de un fin de mes.
    expect(worker, "volvió a aparecer un addMonths local en el worker de créditos").not.toMatch(/function addMonths/);
  });
});
