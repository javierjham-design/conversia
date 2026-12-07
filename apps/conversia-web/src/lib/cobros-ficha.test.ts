import { describe, expect, it } from "vitest";
import { condicionesParaMostrar, fichasDePlanes, type CondicionesDeCobro, type PlanDelPanel } from "./cobros-ficha";

/**
 * Lo que dicen las tarjetas de Cobros (6-dic-2026). El dueño: «en los planes no sale la cantidad
 * de créditos que incluyen» y «el valor de la recarga debe ser variable de acuerdo al plan». El
 * catálogo de prueba es el de producción (v3).
 */
const rec = (plan: string, priceClp: number) => ({ code: `conversia-rec-${plan}`, name: `Recarga ${plan}`, credits: 400, priceClp });
const V3: PlanDelPanel[] = [
  { code: "conversia_creditos_base", name: "Mensual", priceClp: 34_990, periodDays: 30, recarga: rec("mensual", 34_990), features: { aiCreditsIncluded: 400 } },
  { code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69_990, periodDays: 60, recarga: rec("bimestral", 34_990), features: { aiCreditsIncluded: 800 } },
  { code: "conversia_creditos_trimestral", name: "Trimestral", priceClp: 74_990, periodDays: 90, highlight: true, recarga: rec("trimestral", 24_990), features: { aiCreditsIncluded: 1_200 } },
];

describe("fichasDePlanes — cada plan dice lo que incluye y SU recarga", () => {
  const f = fichasDePlanes(V3);

  it.each([
    ["conversia_creditos_base", "400 créditos incluidos", "Válidos los 30 días del período", "$34.990"],
    ["conversia_creditos_bimestral", "800 créditos incluidos", "Válidos los 60 días del período", "$34.990"],
    ["conversia_creditos_trimestral", "1.200 créditos incluidos", "Válidos los 90 días del período", "$24.990"],
  ])("%s", (code, incluye, vigencia, recarga) => {
    expect(f[code].lineas[0]).toBe(incluye);
    expect(f[code].lineas[1]).toBe(vigencia);
    expect(f[code].lineas[2]).toBe(`Si se te acaban antes, la recarga de 400 créditos te sale ${recarga}`);
  });

  it("EL DEFECTO: la recarga es la de CADA plan, y ninguno anuncia los $21.900 del sobre retirado", () => {
    const recargas = Object.fromEntries(Object.entries(f).map(([code, x]) => [code, x.lineas.find((l) => l.includes("recarga"))]));
    expect(recargas.conversia_creditos_base).toContain("$34.990");
    expect(recargas.conversia_creditos_trimestral).toContain("$24.990");
    expect(JSON.stringify(f)).not.toContain("21.900");
  });

  it("EL DUEÑO (7-dic): ninguna tarjeta traduce créditos a respuestas — es ambiguo y varía mucho", () => {
    // Sobre la SALIDA entera (líneas, resumen, ahorro), no sobre el código fuente: así no la
    // engaña un comentario que mencione las respuestas.
    const todo = JSON.stringify(f);
    expect(todo).not.toMatch(/respuesta/i);
    expect(todo).not.toContain("≈");
  });

  it("el ahorro y el «al mes» solo donde de verdad se ahorra (el bimestral es el señuelo)", () => {
    expect(f.conversia_creditos_trimestral.ahorro).toBe("ahorras $29.980 en 90 días");
    expect(f.conversia_creditos_trimestral.porMes).toBe("Menos de $25.000 al mes");
    expect(f.conversia_creditos_bimestral.ahorro).toBeNull();
    expect(f.conversia_creditos_bimestral.porMes).toBeNull();
    expect(f.conversia_creditos_base.ahorro).toBeNull();
  });

  it("el resumen del recuadro de pago dice los créditos y la recarga DEL PLAN elegido", () => {
    expect(f.conversia_creditos_base.resumen).toBe(
      "Incluye 400 créditos, válidos los 30 días del período. Si se te acaban antes, la recarga de 400 créditos de este plan cuesta $34.990.",
    );
    expect(f.conversia_creditos_trimestral.resumen).toContain("1.200 créditos, válidos los 90 días");
    expect(f.conversia_creditos_trimestral.resumen).toContain("cuesta $24.990");
  });

  it("la duración dice el período y que se paga de una vez con IVA", () => {
    expect(f.conversia_creditos_trimestral.duracion).toBe("por 90 días, de una vez · IVA incluido");
  });

  it("un plan viejo (sin créditos declarados) no lleva ficha: no se inventan cifras", () => {
    const g = fichasDePlanes([...V3, { code: "starter", name: "Starter", priceClp: 19_990, periodDays: null }]);
    expect(g.starter).toBeUndefined();
    expect(Object.keys(g)).toHaveLength(3);
  });

  it("un plan sin recarga no promete ninguna", () => {
    const g = fichasDePlanes([{ ...V3[0], recarga: null }]);
    expect(g.conversia_creditos_base.lineas.some((l) => l.includes("recarga"))).toBe(false);
  });
});

describe("condicionesParaMostrar", () => {
  const c: CondicionesDeCobro = { mesesDeLoComprado: 12, graciaCreditos: 100, umbralRecargaCreditos: 50, recargasDelTope: 2, diasAvisoRenovacion: 10 };
  const lista = condicionesParaMostrar(c, V3);
  const de = (id: string) => lista.find((x) => x.id === id)?.texto ?? "";

  it("los números salen del servidor, no del texto", () => {
    expect(de("duracion")).toContain("duran 12 meses");
    expect(de("duracion")).toContain("(30, 60 o 90 días, según el plan)");
    expect(de("recarga-automatica")).toContain("menos de 50 créditos");
    expect(de("recarga-automatica")).toContain("2 recargas al mes");
    expect(de("sin-cortes")).toContain("100 créditos de cortesía");
    expect(de("renovacion")).toContain("10 días antes");
    const otras = condicionesParaMostrar({ ...c, mesesDeLoComprado: 6, graciaCreditos: 40 }, V3);
    expect(otras.find((x) => x.id === "duracion")?.texto).toContain("duran 6 meses");
    expect(otras.find((x) => x.id === "sin-cortes")?.texto).toContain("40 créditos de cortesía");
  });

  it("la recarga se explica con el precio de CADA plan", () => {
    expect(de("recarga")).toContain("recarga de 400 créditos");
    expect(de("recarga")).toContain("Mensual $34.990, Bimestral $34.990, Trimestral $24.990");
  });

  it("dice que los mensajes de WhatsApp los cobra Meta", () => {
    expect(de("whatsapp")).toMatch(/Meta los cobra directamente/);
  });

  it("sin las condiciones del servidor no se muestra ninguna (antes que inventar un número)", () => {
    expect(condicionesParaMostrar(null, V3)).toEqual([]);
  });
});
