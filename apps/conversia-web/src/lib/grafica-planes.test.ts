import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HORIZONTE_MAXIMO_DIAS, comparacionEnElHorizonte, horizonteComun } from "./grafica-planes";

/**
 * LA GRÁFICA DE PLANES.
 *
 * Dibuja la única comparación que un visitante no puede hacer de cabeza: tres planes de 30, 60
 * y 90 días con tres precios distintos. Los tres errores que esta prueba cuida:
 *
 *  1. **Comparar tiempos distintos.** $34.990 contra $74.990 no se compara: lo que se compara
 *     es lo que cuesta cubrir los MISMOS días con cada plan.
 *  2. **Fraccionar una compra.** "1,5 bimestrales" es un total que nadie puede pagar. El
 *     horizonte es el mínimo común múltiplo justamente para que todos los planes entren enteros.
 *  3. **Anunciar un ahorro que no existe.** El bimestral sale MÁS caro que seis mensuales (es el
 *     señuelo del catálogo, a propósito) y un "ahorras -$30" es peor que no decir nada.
 */

const PLANES = [
  { code: "conversia_creditos_base", name: "Mensual", priceClp: 34_990, periodDays: 30 },
  { code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69_990, periodDays: 60 },
  { code: "conversia_creditos_trimestral", name: "Trimestral", priceClp: 74_990, periodDays: 90, destacado: true },
];

describe("el horizonte donde los tres planes se compran enteros", () => {
  it("con 30/60/90 son 180 días, o sea medio año", () => {
    expect(horizonteComun([30, 60, 90])).toBe(180);
    expect(comparacionEnElHorizonte(PLANES)!.meses).toBe(6);
  });

  it("sale del catálogo, no escrito a mano: si cambian los períodos, cambia", () => {
    expect(horizonteComun([30, 45])).toBe(90);
    expect(horizonteComun([7, 30])).toBe(210);
  });

  it("ignora un período imposible en vez de devolver cero o infinito", () => {
    expect(horizonteComun([30, 0, 60])).toBe(60);
    expect(horizonteComun([30, -5])).toBe(30);
    expect(horizonteComun([])).toBe(0);
  });
});

describe("la tabla de la gráfica, con los planes REALES del catálogo", () => {
  const c = comparacionEnElHorizonte(PLANES)!;

  it("cada plan entra una cantidad ENTERA de veces", () => {
    expect(c.filas.map((f) => f.compras)).toEqual([6, 3, 2]);
    for (const f of c.filas) expect(Number.isInteger(f.compras), f.name).toBe(true);
  });

  it("y el total es lo que de verdad pagarías por esos días", () => {
    expect(c.filas.map((f) => f.totalClp)).toEqual([6 * 34_990, 3 * 69_990, 2 * 74_990]);
  });

  it("la barra del trimestral es visiblemente más corta", () => {
    const [mensual, bimestral, trimestral] = c.filas;
    expect(bimestral!.pct).toBe(100);
    expect(mensual!.pct).toBe(100);
    expect(trimestral!.pct).toBeLessThan(80);
  });

  it("el ahorro se anuncia solo donde existe", () => {
    // $209.940 (seis mensuales) − $149.980 (dos trimestrales).
    expect(c.filas.map((f) => f.ahorroClp)).toEqual([null, null, 59_960]);
  });

  it("el señuelo no puede anunciarse como ahorro ni por redondeo", () => {
    const bimestral = c.filas.find((f) => f.name === "Bimestral")!;
    expect(bimestral.totalClp).toBeGreaterThan(c.filas.find((f) => f.name === "Mensual")!.totalClp);
    expect(bimestral.ahorroClp).toBeNull();
  });
});

describe("cuándo NO se dibuja", () => {
  it("con menos de dos planes no hay nada que comparar", () => {
    expect(comparacionEnElHorizonte([PLANES[0]!])).toBeNull();
    expect(comparacionEnElHorizonte([])).toBeNull();
  });

  it("si el horizonte se dispara, no se dibuja en vez de hablar de 1.260 días", () => {
    const raros = [
      { ...PLANES[0]!, periodDays: 28 },
      { ...PLANES[2]!, periodDays: 90 },
    ];
    expect(horizonteComun([28, 90])).toBeGreaterThan(HORIZONTE_MAXIMO_DIAS);
    expect(comparacionEnElHorizonte(raros)).toBeNull();
  });

  it("y un plan sin precio ni período no entra", () => {
    const rotos = [
      { ...PLANES[0]!, priceClp: 0 },
      { ...PLANES[1]!, periodDays: 0 },
      PLANES[2]!,
    ];
    expect(comparacionEnElHorizonte(rotos)).toBeNull();
  });
});

describe("el componente", () => {
  const src = readFileSync(join(__dirname, "..", "components", "publico", "GraficaPlanes.tsx"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("no escribe ninguna cifra: todas salen del catálogo", () => {
    const cifras = src.match(/\$\s?\d[\d.,]{2,}|\b\d{2}[.,]\d{3}\b/g) ?? [];
    expect(cifras, `cifras escritas a mano: ${cifras.join(", ")}`).toEqual([]);
  });

  it("no se dibuja sola cuando no hay comparación honesta", () => {
    expect(src).toContain("if (!c) return null;");
  });

  it("y las barras son CSS, sin una librería de gráficos detrás", () => {
    // La CSP del sitio no admite recursos externos, y una gráfica de tres barras no vale el
    // peso de una librería.
    expect(src).not.toMatch(/from "(recharts|chart\.js|d3|victory)/);
    expect(src).toContain("lp-g-barra");
  });
});
