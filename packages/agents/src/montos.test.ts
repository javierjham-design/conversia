import { describe, expect, it } from "vitest";
import { FRASE_SIN_CIFRA, montoCobrable, montosDeDinero, montosEnTexto, sinMontosInventados } from "./montos.js";

/**
 * Plata que nadie dijo. Los dos casos vistos con IA real el 3-dic-2026:
 *  - un link de pago por $50.000 por un servicio que el negocio no tiene;
 *  - un servicio creado por Convi con un precio que el dueño nunca escribió.
 */

describe("montosEnTexto — como lo escribe un chileno", () => {
  it.each([
    ["el corte sale 12000", 12_000],
    ["el corte sale 12.000", 12_000],
    ["el corte sale $12.000", 12_000],
    ["12 mil el corte", 12_000],
    ["12k", 12_000],
    ["unas 12 lucas", 12_000],
    ["12,5 mil", 12_500],
    ["el plan es de $1.250.000", 1_250_000],
  ])("%s → %d", (texto, n) => {
    expect(montosEnTexto(texto).has(n)).toBe(true);
  });

  it("un texto sin números no tiene montos", () => {
    expect(montosEnTexto("los precios que vienen cargados me parecen bien").size).toBe(0);
  });
});

describe("montoCobrable", () => {
  const precios = [20_000, 0];

  it("EL DEFECTO: $50.000 por un servicio que no existe NO se cobra", () => {
    expect(montoCobrable(50_000, { precios })).toBe(false);
  });

  it("el precio de un servicio cargado sí", () => {
    expect(montoCobrable(20_000, { precios })).toBe(true);
  });

  it("la suma de dos servicios también (un combo dicho en voz alta)", () => {
    expect(montoCobrable(55_000, { precios: [40_000, 15_000] })).toBe(true);
  });

  it("y un monto que el dueño escribió en sus instrucciones de cobro", () => {
    expect(montoCobrable(10_000, { precios, instrucciones: "Antes de agendar cobra un abono de $10.000" })).toBe(true);
  });

  it("un negocio con catálogo de productos arma totales que no se adivinan: no se restringe", () => {
    expect(montoCobrable(37_480, { precios: [], conCatalogo: true })).toBe(true);
  });

  it("cero, negativo o basura nunca", () => {
    expect(montoCobrable(0, { precios: [0] })).toBe(false);
    expect(montoCobrable(-5, { precios: [5] })).toBe(false);
    expect(montoCobrable(Number.NaN, { precios: [5] })).toBe(false);
  });
});

describe("montosDeDinero", () => {
  it.each([
    ["cuesta $40.000 CLP", [40000]],
    ["entre $300.000 y $800.000", [300000, 800000]],
    ["unos 800 mil pesos", [800000]],
    ["40 lucas", [40000]],
    ["$1,5 millones", [1500000]],
    ["el lunes 7 a las 10:00, unos 3 meses", []],
  ])("%j", (texto, esperado) => {
    expect(montosDeDinero(texto)).toEqual(esperado);
  });
});

describe("sinMontosInventados (la respuesta no lleva cifras que nadie dio)", () => {
  const abogados = { precios: [60000, 30000, 40000], textos: ["Primera consulta (pagada) $40.000"] };
  const respuesta =
    "Entiendo su interés. Sin embargo, cada caso es único.\n\nNormalmente, el costo total puede oscilar entre $300.000 y $800.000 CLP, dependiendo de la complejidad del caso. En cuanto al tiempo, depende del caso.\n\n¿Le gustaría agendar una primera consulta de $40.000?";

  it("EL DEFECTO (abogados, ronda 4): el rango inventado sale; el precio real de la consulta queda", () => {
    const r = sinMontosInventados(respuesta, abogados);
    expect(r.quitados).toEqual([300000, 800000]);
    expect(r.texto).not.toMatch(/300\.000|800\.000/);
    expect(r.texto).toContain(FRASE_SIN_CIFRA);
    expect(r.texto).toContain("$40.000");
    expect(r.texto).toContain("En cuanto al tiempo");
  });

  it("los montos de las fuentes, las sumas y las multiplicaciones de un precio valen", () => {
    for (const texto of ["La consulta vale $40.000.", "Las dos te salen $70.000.", "Tres sesiones son $120.000.", "El abono es de $10.000."]) {
      expect(sinMontosInventados(texto, { precios: [40000, 30000], textos: ["Cobra un abono de $10.000 al agendar"] }).quitados).toEqual([]);
    }
  });

  it("sin montos de dinero, no toca nada (horas y fechas no son plata)", () => {
    const t = "Tengo el lunes 7 a las 10:00 o a las 15:30.";
    expect(sinMontosInventados(t, { precios: [], textos: [] })).toEqual({ texto: t, quitados: [] });
  });
});
