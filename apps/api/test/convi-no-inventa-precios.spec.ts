import { describe, expect, it } from "vitest";
import { precioDichoPorElDueno, serviciosParecidos } from "../src/assistant/setup-logic";

/**
 * CONVI NO PONE PRECIOS QUE NADIE DIJO — prueba funcional del 3-dic-2026, con IA real.
 *
 * El dueño de una barbería escribió "los precios que ya vienen cargados me parecen bien" y Convi
 * creó "Corte de cabello $12.000" y "Afeitado $8.000" al lado del "Corte de pelo $10.000" de la
 * plantilla. Desde ese momento el bot del negocio tenía dos precios para el mismo corte.
 */

describe("el precio tiene que haberlo escrito el dueño", () => {
  it("EL DEFECTO: 'me parecen bien' no autoriza ningún precio", () => {
    expect(precioDichoPorElDueno(12_000, "Los servicios que ofrecemos son corte y afeitado. Los precios ya vienen cargados y me parecen bien.")).toBe(false);
  });

  it.each([
    ["el corte a 12 mil", 12_000],
    ["cobro $15.000 la barba", 15_000],
    ["corte 10000", 10_000],
    ["la consulta sale 35 lucas", 35_000],
  ])("'%s' sí autoriza %d", (texto, precio) => {
    expect(precioDichoPorElDueno(precio, texto)).toBe(true);
  });

  it("un número distinto al que dijo no pasa por redondeo", () => {
    expect(precioDichoPorElDueno(12_500, "el corte a 12 mil")).toBe(false);
  });
});

describe("ante un servicio PARECIDO se pregunta, no se duplica", () => {
  const cargados = [{ name: "Corte de pelo" }, { name: "Perfilado de barba" }, { name: "Corte + barba" }];

  it("EL DEFECTO: 'Corte de cabello' se parece a 'Corte de pelo' (y a 'Corte + barba')", () => {
    expect(serviciosParecidos("Corte de cabello", cargados).map((s) => s.name)).toEqual(["Corte de pelo", "Corte + barba"]);
  });

  it("uno que contiene al otro también", () => {
    expect(serviciosParecidos("Barba", [{ name: "Perfilado de barba" }]).length).toBe(1);
  });

  it("uno de verdad nuevo pasa", () => {
    expect(serviciosParecidos("Tintura", cargados)).toEqual([]);
    expect(serviciosParecidos("Afeitado clásico", cargados)).toEqual([]);
  });

  it("las palabras vacías no cuentan como parecido ('de', 'con', 'para')", () => {
    expect(serviciosParecidos("Masaje de espalda", [{ name: "Limpieza de cutis" }])).toEqual([]);
  });
});
