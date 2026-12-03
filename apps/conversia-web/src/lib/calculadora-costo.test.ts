import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AVISO_DEL_ESTIMADO,
  CREDITOS_POR_CONVERSACION,
  CREDITOS_POR_RESPUESTA,
  arranqueDelDeslizador,
  costoPorPlan,
  creditosPorDia,
  planSugerido,
  respuestasDeCreditos,
  topeDelDeslizador,
} from "./calculadora-costo";

/**
 * LA CALCULADORA DE COSTO de `/precios`.
 *
 * Contesta lo único que alguien se pregunta antes de pagar: «con lo que me escriben al día,
 * ¿cuánto me va a costar?». Equivocarse cuesta en las dos direcciones: de menos, el cliente se
 * queda sin créditos a mitad del período; de más, no compra.
 *
 * Los errores que esta prueba cuida:
 *
 *  1. **La unidad equivocada.** Lo único que se cobra es la RESPUESTA de la IA. La pantalla
 *     estuvo publicada preguntando por mensajes (y cuadruplicaba el consumo) y después por
 *     clientes (cada uno cobrado como una conversación completa, aunque la mitad no conteste y
 *     esos no gasten nada). Las dos hacían ver el servicio carísimo.
 *  2. **Prometer de más.** Las respuestas que rinde un plan van a la decena y hacia abajo, con
 *     los créditos por respuesta en el borde alto de lo medido.
 *  3. **Abrir la página con un precio que no es el de la vitrina.** El deslizador arranca donde
 *     los créditos incluidos del plan más corto alcanzan.
 *  4. **Comparar «al mes» entre períodos distintos.** Se calcula por PERÍODO completo y el «por
 *     mes» queda solo como regla de comparación, con 30 días fijos.
 *  5. **Sumar la recarga equivocada.** Cada plan tiene la SUYA.
 *  6. **Decir que un plan alcanza cuando no alcanza.**
 *
 * Los planes de estas pruebas son los REALES del catálogo v3.
 */

const PLANES = [
  { code: "conversia_creditos_base", name: "Mensual", priceClp: 34_990, periodDays: 30, creditos: 400, recarga: { code: "conversia-rec-mensual", credits: 400, priceClp: 34_990 } },
  { code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69_990, periodDays: 60, creditos: 800, recarga: { code: "conversia-rec-bimestral", credits: 400, priceClp: 34_990 } },
  { code: "conversia_creditos_trimestral", name: "Trimestral", priceClp: 74_990, periodDays: 90, creditos: 1_200, recarga: { code: "conversia-rec-trimestral", credits: 400, priceClp: 24_990 } },
];

/** El fuente SIN comentarios: un comentario que nombra un precio no es una promesa. */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("la copia de la fórmula no se puede desincronizar", () => {
  it("los créditos por conversación son los MISMOS que en `@conversia/agents`", () => {
    // Esta app no depende de los paquetes del monorepo (se despliega aparte), así que la cifra
    // está copiada. Si la fórmula cambia y la copia no, nada falla: este test es lo único que lo
    // impide.
    const fuente = readFileSync(join(__dirname, "..", "..", "..", "..", "packages", "agents", "src", "credit-estimate.ts"), "utf8");
    const m = fuente.match(/CREDITOS_POR_CONVERSACION_POR_DEFECTO = ([0-9.]+)/);
    expect(m, "no encontré la constante en packages/agents/src/credit-estimate.ts").toBeTruthy();
    expect(CREDITOS_POR_CONVERSACION).toBe(Number(m![1]));
  });

  it("los créditos por RESPUESTA están dentro de lo MEDIDO, en el borde alto", () => {
    // Medido: 1,04 (Digital-Dent, septiembre) y 1,09 (auditoría del 1-dic). Por debajo de lo
    // medido la página prometería respuestas que el cliente no va a recibir.
    expect(CREDITOS_POR_RESPUESTA).toBeGreaterThanOrEqual(1.09);
    expect(CREDITOS_POR_RESPUESTA).toBeLessThanOrEqual(1.2);
  });
});

describe("la UNIDAD: lo que se cobra es la respuesta de la IA, no el cliente", () => {
  it("una respuesta al día gasta ~1 crédito, no los 4,5 de una conversación", () => {
    // Si alguien vuelve a cobrar cada contacto como una conversación completa, esto se
    // cuadruplica y la página vuelve a asustar.
    expect(creditosPorDia(1)).toBeCloseTo(CREDITOS_POR_RESPUESTA);
    expect(creditosPorDia(1)).toBeLessThan(2);
    expect(creditosPorDia(10)).toBeCloseTo(11);
  });

  it("cero es cero, no un mínimo inventado", () => {
    expect(creditosPorDia(0)).toBe(0);
    expect(creditosPorDia(-5)).toBe(0);
  });

  it("y acepta un promedio propio distinto", () => {
    expect(creditosPorDia(10, 2)).toBe(20);
  });

  it("EL DEFECTO: 9 clientes al día imprimían una cifra que asustaba", () => {
    // Con la unidad vieja (cada cliente = una conversación de 4,5 créditos) 9 clientes al día
    // eran 1.215 créditos al mes: el Mensual + 3 recargas, $139.960 debajo de una tarjeta de
    // $34.990. Contado en respuestas, el plan de la vitrina cubre 12 respuestas al día, todos
    // los días, y un contacto que no contesta no gasta nada.
    const viejo = Math.round(9 * CREDITOS_POR_CONVERSACION * 30);
    expect(viejo).toBeGreaterThan(400 * 3);
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 12 });
    expect(c[0]!.alcanzaSolo).toBe(true);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990);
  });
});

describe("cuántas respuestas rinde un plan", () => {
  it("a la decena y hacia abajo: prometer de menos", () => {
    expect(respuestasDeCreditos(400)).toBe(360);
    expect(respuestasDeCreditos(800)).toBe(720);
    expect(respuestasDeCreditos(1_200)).toBe(1_090);
    expect(respuestasDeCreditos(200)).toBe(180);
  });

  it("nunca promete más respuestas que créditos", () => {
    for (const n of [1, 5, 50, 400, 1_200, 10_000]) expect(respuestasDeCreditos(n), String(n)).toBeLessThanOrEqual(n);
  });

  it("con pocos créditos no redondea a cero algo que sí existe", () => {
    expect(respuestasDeCreditos(5)).toBe(4);
    expect(respuestasDeCreditos(0)).toBe(0);
    expect(respuestasDeCreditos(-10)).toBe(0);
  });
});

describe("los extremos del deslizador salen del catálogo", () => {
  it("arranca en las respuestas al día que los créditos INCLUIDOS del plan más corto cubren", () => {
    // 400 créditos / 1,1 por respuesta / 30 días = 12,1 → 12.
    expect(arranqueDelDeslizador(PLANES)).toBe(12);
  });

  it("y en ese arranque los tres planes alcanzan sin recargar", () => {
    // Es la regla, no el número: en el arranque la página muestra el precio de la vitrina y no
    // «plan + recarga». Redondear hacia arriba en vez de hacia abajo rompe justo esto.
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: arranqueDelDeslizador(PLANES) });
    expect(c.map((x) => x.alcanzaSolo)).toEqual([true, true, true]);
    expect(c.map((x) => x.totalDelPeriodoClp)).toEqual([34_990, 69_990, 74_990]);
  });

  it("nunca arranca en 0, ni con un catálogo que no declara créditos", () => {
    expect(arranqueDelDeslizador([{ ...PLANES[0]!, creditos: 1 }])).toBe(1);
    expect(arranqueDelDeslizador([{ ...PLANES[0]!, creditos: 0 }])).toBe(1);
    expect(arranqueDelDeslizador([])).toBe(1);
  });

  it("el tope es cinco veces el arranque: arriba de ahí no se imprime un precio, se conversa", () => {
    expect(topeDelDeslizador(PLANES)).toBe(arranqueDelDeslizador(PLANES) * 5);
  });
});

describe("el costo de cada plan, por PERÍODO", () => {
  it("con 12 respuestas al día los tres alcanzan sin recargar", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 12 });
    expect(c.map((x) => x.creditosDelPeriodo)).toEqual([396, 792, 1_188]);
    expect(c.map((x) => x.alcanzaSolo)).toEqual([true, true, true]);
  });

  it("con 13 al día ninguno alcanza: la página lo dice antes de pagar", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 13 });
    expect(c.map((x) => x.recargas)).toEqual([1, 1, 1]);
  });

  it("suma la recarga DE ESE plan, no la más barata", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 30 });
    expect(c[0]!.recargas).toBe(2);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990 + 2 * 34_990);
    expect(c[2]!.recargas).toBe(5);
    expect(c[2]!.totalDelPeriodoClp).toBe(74_990 + 5 * 24_990);
  });

  it("el «por mes» usa 30 días FIJOS", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 12 });
    expect(c[0]!.porMesClp).toBe(34_990);
    expect(c[2]!.porMesClp).toBe(Math.round((74_990 / 90) * 30));
  });

  it("el costo por respuesta sale del total del período", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 12 });
    expect(c[2]!.porRespuestaClp).toBe(Math.round(74_990 / (12 * 90)));
    expect(c[0]!.respuestasDelPeriodo).toBe(360);
  });

  it("con cero respuestas no divide por cero", () => {
    for (const x of costoPorPlan({ planes: PLANES, respuestasPorDia: 0 })) {
      expect(Number.isFinite(x.porRespuestaClp), x.code).toBe(true);
      expect(x.recargas, x.code).toBe(0);
    }
  });

  it("un plan sin recarga que NO cubre el período no dice «te alcanza»", () => {
    const sinRecarga = [{ ...PLANES[0]!, recarga: null }];
    const c = costoPorPlan({ planes: sinRecarga, respuestasPorDia: 50 });
    expect(c[0]!.alcanzaSolo).toBe(false);
    expect(c[0]!.recargas).toBe(0);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990);
  });
});

describe("qué plan sugerir", () => {
  it("el más barato POR MES", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 12 });
    expect(planSugerido(c)!.code).toBe("conversia_creditos_trimestral");
  });

  it("y se decide por el número, no por el supuesto de que el trimestral siempre gana", () => {
    const c = costoPorPlan({ planes: PLANES, respuestasPorDia: 60 });
    expect(planSugerido(c)!.porMesClp).toBe(Math.min(...c.map((x) => x.porMesClp)));
  });

  it("ante empate gana el período MÁS CORTO: compromete menos plata", () => {
    const empatados = [
      { ...PLANES[2]!, priceClp: 90_000, recarga: null },
      { ...PLANES[0]!, priceClp: 30_000, recarga: null },
    ];
    expect(planSugerido(costoPorPlan({ planes: empatados, respuestasPorDia: 1 }))!.periodDays).toBe(30);
  });

  it("sin planes no sugiere nada", () => {
    expect(planSugerido([])).toBeNull();
  });
});

describe("la pantalla", () => {
  const src = sinComentarios(readFileSync(join(__dirname, "..", "app", "precios", "calculadora.tsx"), "utf8"));

  it("no escribe ningún precio: todos llegan del catálogo", () => {
    for (const n of ["34990", "69990", "74990", "24990", "34.990", "74.990"]) {
      expect(src, `la calculadora no puede traer ${n}`).not.toContain(n);
    }
  });

  it("tampoco los extremos del deslizador: salen del catálogo", () => {
    expect(src).toContain("arranqueDelDeslizador");
    expect(src).toContain("max={tope}");
    expect(src).not.toMatch(/max=[{] *[0-9]/);
  });

  it("pregunta por los mensajes que RESPONDE la IA, no por clientes", () => {
    // La unidad de la pregunta tiene que ser la del cobro: contar clientes cobra como
    // conversación completa a quien ni siquiera contestó.
    expect(src).toContain("respuestasPorDia:");
    expect(src).not.toMatch(/conversacionesPorDia|Clientes que te escriben/);
    expect(src).toMatch(/Mensajes que responde tu asistente al d[íi]a/);
  });

  it("y dice, al lado del número, que los clientes no tienen límite", () => {
    expect(src).toMatch(/no tienen l[íi]mite/);
    expect(src).toMatch(/no gasta nada/);
  });

  it("y dice que es un estimado", () => {
    expect(AVISO_DEL_ESTIMADO).toMatch(/estimado/i);
    expect(AVISO_DEL_ESTIMADO).toMatch(/1 crédito/);
    expect(src).toContain("AVISO_DEL_ESTIMADO");
  });

  it("muestra los TRES planes, no solo el sugerido", () => {
    expect(src).toContain("costos.map(");
  });

  it("explica QUÉ está sumando cuando el total sube", () => {
    expect(src).toContain("${c.recargas} recarga");
  });
});
