import { describe, expect, it } from "vitest";
import { montoCobrable, montosEnTexto } from "./montos.js";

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
