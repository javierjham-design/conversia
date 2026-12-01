import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AVISO_DEL_ESTIMADO, CREDITOS_POR_CONVERSACION, costoPorPlan, creditosPorDia, planSugerido } from "./calculadora-costo";

/**
 * M3.7 — LA CALCULADORA DE COSTO.
 *
 * Contesta lo único que alguien se pregunta antes de pagar: «con los mensajes que recibo al día,
 * ¿cuánto me va a costar?». Equivocarse cuesta en las dos direcciones: de menos, el cliente se
 * queda sin créditos a mitad del período y siente que lo que compró no alcanzaba; de más, no
 * compra.
 *
 * Los cuatro errores que esta prueba cuida:
 *
 *  1. **Comparar «al mes» entre períodos distintos.** Dividir el trimestral por tres da un número
 *     que no es lo que se cobra ni cuándo se cobra. Se calcula por PERÍODO completo y el «por
 *     mes» queda solo como regla de comparación, con 30 días fijos.
 *  2. **Sumar la recarga equivocada.** Cada plan tiene la SUYA y el servidor rechaza las demás:
 *     un total armado con la recarga más barata del catálogo es un precio que no se puede pagar.
 *  3. **Decir que un plan alcanza cuando no alcanza.** Es el defecto que esta prueba encontró en
 *     la primera versión del código: un plan sin recarga declarada salía como «te alcanza» solo
 *     porque no había recarga que sumar.
 *  4. **Perder de vista la fórmula.** Los créditos por conversación son una copia local; si la
 *     fórmula cambia y la copia no, la calculadora miente sin que nada falle.
 *
 * Los planes de estas pruebas son los REALES del catálogo v3.
 */

const PLANES = [
  { code: "conversia_creditos_base", name: "Mensual", priceClp: 34_990, periodDays: 30, creditos: 400, recarga: { code: "conversia-rec-mensual", credits: 400, priceClp: 34_990 } },
  { code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69_990, periodDays: 60, creditos: 800, recarga: { code: "conversia-rec-bimestral", credits: 400, priceClp: 34_990 } },
  { code: "conversia_creditos_trimestral", name: "Trimestral", priceClp: 74_990, periodDays: 90, creditos: 1_200, recarga: { code: "conversia-rec-trimestral", credits: 400, priceClp: 24_990 } },
];

describe("la copia de la fórmula no se puede desincronizar", () => {
  it("los créditos por conversación son los MISMOS que en `@conversia/agents`", () => {
    // Esta app no depende de los paquetes del monorepo (se despliega aparte), así que la cifra
    // está copiada. Si la fórmula cambia y la copia no, la calculadora miente con seguridad y
    // nada falla: este test es lo único que lo impide.
    const fuente = readFileSync(join(__dirname, "..", "..", "..", "..", "packages", "agents", "src", "credit-estimate.ts"), "utf8");
    const m = fuente.match(/CREDITOS_POR_CONVERSACION_POR_DEFECTO = ([\d.]+)/);
    expect(m, "no encontré la constante en packages/agents/src/credit-estimate.ts").toBeTruthy();
    expect(CREDITOS_POR_CONVERSACION).toBe(Number(m![1]));
  });
});

describe("cuántos créditos consume", () => {
  it("un mensaje de cliente es una conversación", () => {
    expect(creditosPorDia(10)).toBe(45);
    expect(creditosPorDia(3)).toBe(13.5);
  });

  it("cero mensajes es cero, no un mínimo inventado", () => {
    expect(creditosPorDia(0)).toBe(0);
    expect(creditosPorDia(-5)).toBe(0);
  });

  it("y acepta un promedio propio distinto del de la fórmula", () => {
    expect(creditosPorDia(10, 8)).toBe(80);
  });
});

describe("el costo de cada plan, por PERÍODO", () => {
  it("con 2 mensajes al día los tres alcanzan sin recargar", () => {
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 2 });
    expect(c.map((x) => x.creditosDelPeriodo)).toEqual([270, 540, 810]);
    expect(c.map((x) => x.alcanzaSolo)).toEqual([true, true, true]);
    expect(c.map((x) => x.totalDelPeriodoClp)).toEqual([34_990, 69_990, 74_990]);
  });

  it("con 3 al día, ninguno alcanza — y el mensual se queda corto por 5 créditos", () => {
    // Es justo el dato que alguien necesita antes de pagar: el mensual se ve suficiente y no lo es.
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 3 });
    expect(c[0]!.creditosDelPeriodo).toBe(405);
    expect(c[0]!.creditosIncluidos).toBe(400);
    expect(c.map((x) => x.recargas)).toEqual([1, 1, 1]);
  });

  it("suma la recarga DE ESE plan, no la más barata", () => {
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 10 });
    expect(c[0]!.recargas).toBe(3);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990 + 3 * 34_990);
    expect(c[2]!.recargas).toBe(8);
    expect(c[2]!.totalDelPeriodoClp).toBe(74_990 + 8 * 24_990);
  });

  it("el «por mes» usa 30 días FIJOS", () => {
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 2 });
    expect(c[0]!.porMesClp).toBe(34_990);
    expect(c[2]!.porMesClp).toBe(Math.round((74_990 / 90) * 30));
  });

  it("el costo por conversación sale del total del período", () => {
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 2 });
    expect(c[2]!.porConversacionClp).toBe(Math.round(74_990 / 180));
  });

  it("con cero mensajes no divide por cero", () => {
    for (const x of costoPorPlan({ planes: PLANES, mensajesPorDia: 0 })) {
      expect(Number.isFinite(x.porConversacionClp), x.code).toBe(true);
      expect(x.recargas, x.code).toBe(0);
    }
  });

  it("un plan sin recarga que NO cubre el período no dice «te alcanza»", () => {
    // El defecto de la primera versión: `alcanzaSolo` miraba si había recargas que sumar en vez
    // de si los créditos incluidos cubrían el período. Un plan sin recarga salía «suficiente».
    const sinRecarga = [{ ...PLANES[0]!, recarga: null }];
    const c = costoPorPlan({ planes: sinRecarga, mensajesPorDia: 50 });
    expect(c[0]!.alcanzaSolo).toBe(false);
    expect(c[0]!.recargas).toBe(0);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990);
  });
});

describe("qué plan sugerir", () => {
  it("el más barato POR MES", () => {
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 2 });
    expect(planSugerido(c)!.code).toBe("conversia_creditos_trimestral");
  });

  it("y se decide por el número, no por el supuesto de que el trimestral siempre gana", () => {
    const c = costoPorPlan({ planes: PLANES, mensajesPorDia: 30 });
    expect(planSugerido(c)!.porMesClp).toBe(Math.min(...c.map((x) => x.porMesClp)));
  });

  it("ante empate gana el período MÁS CORTO: compromete menos plata", () => {
    const empatados = [
      { ...PLANES[2]!, priceClp: 90_000, recarga: null },
      { ...PLANES[0]!, priceClp: 30_000, recarga: null },
    ];
    expect(planSugerido(costoPorPlan({ planes: empatados, mensajesPorDia: 1 }))!.periodDays).toBe(30);
  });

  it("sin planes no sugiere nada", () => {
    expect(planSugerido([])).toBeNull();
  });
});

describe("la pantalla", () => {
  const src = readFileSync(join(__dirname, "..", "app", "precios", "calculadora.tsx"), "utf8");

  it("no escribe ningún precio: todos llegan del catálogo", () => {
    // Un precio escrito en el componente se desincroniza del catálogo y entonces la calculadora
    // miente con total seguridad.
    for (const n of ["34990", "69990", "74990", "24990", "34.990", "74.990"]) {
      expect(src, `la calculadora no puede traer ${n}`).not.toContain(n);
    }
  });

  it("y dice que es un estimado", () => {
    expect(AVISO_DEL_ESTIMADO).toMatch(/estimado/i);
    expect(AVISO_DEL_ESTIMADO).toMatch(/conversen tus clientes/i);
    expect(src).toContain("AVISO_DEL_ESTIMADO");
  });

  it("muestra los TRES planes, no solo el sugerido", () => {
    // Con qué plazo alguien se siente cómodo comprometiendo plata es una decisión suya.
    expect(src).toContain("costos.map(");
  });

  it("explica QUÉ está sumando cuando el total sube", () => {
    // Un total más alto sin explicación parece un error de la página o un cobro escondido.
    expect(src).toMatch(/Incluye \$\{c\.recargas\} recarga/);
  });
});
