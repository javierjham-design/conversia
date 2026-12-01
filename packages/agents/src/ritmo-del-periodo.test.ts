import { describe, expect, it } from "vitest";
import { ritmoDelPeriodo } from "./credit-estimate.js";

/**
 * «TE ALCANZAN HASTA EL DÍA 76 DE 90».
 *
 * Con el catálogo v3 el cliente paga 30, 60 o 90 días de una vez. «Te quedan 18 días de saldo»
 * no contesta lo único que quiere saber: **si llega al final de lo que ya pagó**. Un trimestral
 * con saldo para 40 días está en problemas; un mensual con saldo para 40, no — y el mismo número
 * en pantalla significa cosas opuestas según el plan.
 *
 * Lo que esta prueba cuida son los bordes donde un medidor miente de la peor forma: la que
 * tranquiliza. Un `null` honesto («todavía no hay ritmo medible») es mejor que una proyección
 * inventada, porque el cliente decide con ella si recarga o no.
 */

const DIA = 86_400_000;
const INICIO = new Date("2026-12-01T00:00:00.000Z");
const finA = (dias: number) => new Date(INICIO.getTime() + dias * DIA);
const enElDia = (n: number) => new Date(INICIO.getTime() + (n - 1) * DIA + 12 * 3_600_000);

describe("dónde estamos del período", () => {
  it("día 1 de 90 el primer día, y quedan 90", () => {
    // `diasRestantes` se redondea HACIA ARRIBA: a mediodía del día 1 faltan 89,5 días y se
    // informan 90. El día que corre cuenta en los dos lados («día 1 de 90 · quedan 90 días»),
    // que es como lo lee una persona; hacia abajo, el último día diría «quedan 0» con el
    // servicio todavía activo.
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(1), saldo: 1200, porDia: null })!;
    expect(r.diasDelPeriodo).toBe(90);
    expect(r.diaActual).toBe(1);
    expect(r.diasRestantes).toBe(90);
  });

  it("el último día queda 1, no 0: el servicio sigue activo", () => {
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(90), saldo: 10, porDia: null })!;
    expect(r.diaActual).toBe(90);
    expect(r.diasRestantes).toBe(1);
  });

  it("día 45 de 90 a mitad de camino", () => {
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(45), saldo: 600, porDia: null })!;
    expect(r.diaActual).toBe(45);
    expect(r.diasRestantes).toBe(46);
  });

  it("los tres períodos del catálogo se miden igual", () => {
    for (const dias of [30, 60, 90]) {
      const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(dias), ahora: enElDia(1), saldo: 400, porDia: null })!;
      expect(r.diasDelPeriodo, `${dias} días`).toBe(dias);
    }
  });

  it("sin período no hay medidor: no se inventa uno", () => {
    // Una cuenta en la prueba, o recién creada, no tiene período. Mostrar «día 1 de 30» ahí
    // sería afirmar que pagó algo.
    expect(ritmoDelPeriodo({ inicio: null, fin: finA(30), ahora: enElDia(1), saldo: 1, porDia: 1 })).toBeNull();
    expect(ritmoDelPeriodo({ inicio: INICIO, fin: null, ahora: enElDia(1), saldo: 1, porDia: 1 })).toBeNull();
    expect(ritmoDelPeriodo({ inicio: undefined, fin: undefined, ahora: enElDia(1), saldo: 1, porDia: 1 })).toBeNull();
  });

  it("un período de 0 días o invertido es un dato roto, no un medidor", () => {
    expect(ritmoDelPeriodo({ inicio: INICIO, fin: INICIO, ahora: INICIO, saldo: 1, porDia: 1 })).toBeNull();
    expect(ritmoDelPeriodo({ inicio: finA(90), fin: INICIO, ahora: INICIO, saldo: 1, porDia: 1 })).toBeNull();
  });

  it("nunca muestra un «día -3 de 90» ni un «día 120 de 90»", () => {
    // Una fecha de inicio en el futuro (reloj desfasado) o un período ya terminado. Los dos
    // producen un número que en pantalla se lee como un error del sistema.
    const antes = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: new Date(INICIO.getTime() - 5 * DIA), saldo: 1200, porDia: 10 })!;
    expect(antes.diaActual).toBe(1);
    const despues = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: finA(120), saldo: 0, porDia: 10 })!;
    expect(despues.diaActual).toBe(90);
    expect(despues.diasRestantes).toBe(0);
  });
});

describe("hasta qué día alcanza el saldo", () => {
  it("el ejemplo del encargo: 1.200 créditos, usados 530, alcanza hasta el día 76 de 90", () => {
    // Día 30 de 90, quedan 670 créditos, ritmo de 14,5 por día → 46 días más → día 76.
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(30), saldo: 670, porDia: 14.5 })!;
    expect(r.diaActual).toBe(30);
    expect(r.alcanzaHastaDia).toBe(76);
    expect(r.llegaAlFin).toBe(false);
  });

  it("si el saldo sobra, alcanza hasta el ÚLTIMO día y no más allá", () => {
    // «Te alcanza hasta el día 140 de 90» no significa nada: el período se termina en 90.
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(10), saldo: 5000, porDia: 1 })!;
    expect(r.alcanzaHastaDia).toBe(90);
    expect(r.llegaAlFin).toBe(true);
    expect(r.faltanProyectados).toBe(0);
  });

  it("cuánto falta para llegar al fin, redondeado HACIA ARRIBA", () => {
    // Hacia abajo, el cliente compra justo lo que le falta menos un crédito y se queda corto
    // el último día — que es el día en que menos quiere quedarse sin bot.
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(30), saldo: 100, porDia: 14.5 })!;
    // Le alcanza 6 días de los 61 que faltan → 55 días × 14,5 = 797,5 → 798.
    expect(r.diasRestantes).toBe(61);
    expect(r.faltanProyectados).toBe(798);
  });

  it("sin ritmo medible NO se proyecta nada", () => {
    // Menos de una semana de consumo no es un ritmo. Un `null` acá es la diferencia entre «no
    // lo sé todavía» y una cifra que el cliente va a usar para decidir.
    for (const porDia of [null, 0, -3]) {
      const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(30), saldo: 670, porDia })!;
      expect(r.alcanzaHastaDia, String(porDia)).toBeNull();
      expect(r.faltanProyectados, String(porDia)).toBeNull();
      expect(r.llegaAlFin, String(porDia)).toBeNull();
      // Pero el período sí se informa: eso se sabe sin ritmo.
      expect(r.diasDelPeriodo).toBe(90);
      expect(r.diaActual).toBe(30);
    }
  });

  it("saldo cero o negativo (en gracia): alcanza hasta HOY, y falta todo lo que resta", () => {
    const r = ritmoDelPeriodo({ inicio: INICIO, fin: finA(90), ahora: enElDia(30), saldo: -20, porDia: 10 })!;
    expect(r.alcanzaHastaDia).toBe(30);
    expect(r.llegaAlFin).toBe(false);
    expect(r.faltanProyectados).toBe(610); // 61 días × 10
  });

  it("el mismo saldo y ritmo significan cosas OPUESTAS según el plan", () => {
    // Es la razón de existir de este medidor: 400 créditos a 10 por día alcanzan de sobra en un
    // mensual y se quedan a mitad de camino en un trimestral.
    const comun = { inicio: INICIO, ahora: enElDia(1), saldo: 400, porDia: 10 };
    const mensual = ritmoDelPeriodo({ ...comun, fin: finA(30) })!;
    const trimestral = ritmoDelPeriodo({ ...comun, fin: finA(90) })!;
    expect(mensual.llegaAlFin).toBe(true);
    expect(trimestral.llegaAlFin).toBe(false);
    expect(trimestral.faltanProyectados).toBe(500); // le faltan 50 días × 10
  });
});
