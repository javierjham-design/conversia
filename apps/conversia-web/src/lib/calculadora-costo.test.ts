import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AVISO_DEL_ESTIMADO,
  CREDITOS_POR_CONVERSACION,
  MENSAJES_POR_CONVERSACION,
  arranqueDelDeslizador,
  conversacionesDeMensajes,
  costoPorPlan,
  creditosPorDia,
  planSugerido,
  topeDelDeslizador,
} from "./calculadora-costo";

/**
 * LA CALCULADORA DE COSTO de `/precios`.
 *
 * Contesta lo único que alguien se pregunta antes de pagar: «con los clientes que me escriben al
 * día, ¿cuánto me va a costar?». Equivocarse cuesta en las dos direcciones: de menos, el cliente
 * se queda sin créditos a mitad del período y siente que lo que compró no alcanzaba; de más, no
 * compra.
 *
 * Los cinco errores que esta prueba cuida:
 *
 *  1. **Mezclar MENSAJES con CONVERSACIONES.** Es el defecto con el que esta pantalla estuvo
 *     publicada: preguntaba por mensajes y multiplicaba por los créditos de una conversación, o
 *     sea ~4 veces el consumo real (medido: 3,89 mensajes de cliente por conversación). Con el
 *     volumen de un negocio chico, la calculadora declaraba que el plan de la vitrina no
 *     alcanzaba y le sumaba una recarga.
 *  2. **Abrir la página con un precio que no es el de la vitrina.** El deslizador arranca donde
 *     los créditos incluidos del plan más corto alcanzan; si arranca un número más arriba, lo
 *     primero que se lee es «plan + recarga».
 *  3. **Comparar «al mes» entre períodos distintos.** Dividir el trimestral por tres da un
 *     número que no es lo que se cobra ni cuándo se cobra. Se calcula por PERÍODO completo y el
 *     «por mes» queda solo como regla de comparación, con 30 días fijos.
 *  4. **Sumar la recarga equivocada.** Cada plan tiene la SUYA y el servidor rechaza las demás:
 *     un total armado con la recarga más barata del catálogo es un precio que no se puede pagar.
 *  5. **Decir que un plan alcanza cuando no alcanza.** Es el defecto que esta prueba encontró en
 *     la primera versión del código: un plan sin recarga declarada salía como «te alcanza» solo
 *     porque no había recarga que sumar.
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
    // está copiada. Si la fórmula cambia y la copia no, la calculadora miente con seguridad y
    // nada falla: este test es lo único que lo impide.
    const fuente = readFileSync(join(__dirname, "..", "..", "..", "..", "packages", "agents", "src", "credit-estimate.ts"), "utf8");
    const m = fuente.match(/CREDITOS_POR_CONVERSACION_POR_DEFECTO = ([\d.]+)/);
    expect(m, "no encontré la constante en packages/agents/src/credit-estimate.ts").toBeTruthy();
    expect(CREDITOS_POR_CONVERSACION).toBe(Number(m![1]));
  });
});

describe("la UNIDAD: lo que se cobra es la conversación, no el mensaje", () => {
  it("una conversación al día consume los créditos de UNA conversación", () => {
    // Si alguien vuelve a multiplicar por los mensajes de la conversación, esto se cuadruplica.
    expect(creditosPorDia(1)).toBe(CREDITOS_POR_CONVERSACION);
    expect(creditosPorDia(10)).toBe(45);
    expect(creditosPorDia(3)).toBe(13.5);
  });

  it("cero es cero, no un mínimo inventado", () => {
    expect(creditosPorDia(0)).toBe(0);
    expect(creditosPorDia(-5)).toBe(0);
  });

  it("y acepta un promedio propio distinto del de la fórmula", () => {
    expect(creditosPorDia(10, 8)).toBe(80);
  });

  it("traduce mensajes a conversaciones con el promedio MEDIDO, no 1 a 1", () => {
    // 3,89 mensajes de cliente por conversación (prod, 90 días, 8.253 mensajes). Un 1 a 1 era
    // exactamente el defecto.
    expect(MENSAJES_POR_CONVERSACION).toBeGreaterThan(3);
    expect(conversacionesDeMensajes(4)).toBe(1);
    expect(conversacionesDeMensajes(20)).toBe(5);
  });

  it("pero «me escriben 2 mensajes al día» no es «no me escribe nadie»", () => {
    expect(conversacionesDeMensajes(1)).toBe(1);
    expect(conversacionesDeMensajes(0)).toBe(0);
  });

  it("EL DEFECTO: con el volumen de un negocio chico el plan de la vitrina SÍ alcanza", () => {
    // 5 mensajes de clientes al día — el ejemplo con el que la pantalla estuvo publicada.
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: conversacionesDeMensajes(5) });
    expect(c[0]!.alcanzaSolo).toBe(true);
    expect(c[0]!.recargas).toBe(0);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990);
    // Leído como si 5 mensajes fueran 5 conversaciones, el mismo caso pedía una recarga: el
    // doble del precio anunciado, impreso debajo de la tarjeta que lo anuncia.
    expect(costoPorPlan({ planes: PLANES, conversacionesPorDia: 5 })[0]!.recargas).toBe(1);
  });
});

describe("los extremos del deslizador salen del catálogo", () => {
  it("arranca en el volumen que los créditos INCLUIDOS del plan más corto cubren", () => {
    // 400 créditos / 4,5 por conversación / 30 días = 2,96 → 2.
    expect(arranqueDelDeslizador(PLANES)).toBe(2);
  });

  it("y en ese arranque los tres planes alcanzan sin recargar", () => {
    // Es la regla, no el número: en el arranque la página muestra el precio de la vitrina y no
    // «plan + recarga». Redondear hacia arriba en vez de hacia abajo rompe justo esto.
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: arranqueDelDeslizador(PLANES) });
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
    expect(topeDelDeslizador(PLANES)).toBeGreaterThan(arranqueDelDeslizador(PLANES));
  });
});

describe("el costo de cada plan, por PERÍODO", () => {
  it("con 2 conversaciones al día los tres alcanzan sin recargar", () => {
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 2 });
    expect(c.map((x) => x.creditosDelPeriodo)).toEqual([270, 540, 810]);
    expect(c.map((x) => x.alcanzaSolo)).toEqual([true, true, true]);
    expect(c.map((x) => x.totalDelPeriodoClp)).toEqual([34_990, 69_990, 74_990]);
  });

  it("con 3 al día, ninguno alcanza — y el mensual se queda corto por 5 créditos", () => {
    // Es justo el dato que alguien necesita antes de pagar: el mensual se ve suficiente y no lo es.
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 3 });
    expect(c[0]!.creditosDelPeriodo).toBe(405);
    expect(c[0]!.creditosIncluidos).toBe(400);
    expect(c.map((x) => x.recargas)).toEqual([1, 1, 1]);
  });

  it("suma la recarga DE ESE plan, no la más barata", () => {
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 10 });
    expect(c[0]!.recargas).toBe(3);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990 + 3 * 34_990);
    expect(c[2]!.recargas).toBe(8);
    expect(c[2]!.totalDelPeriodoClp).toBe(74_990 + 8 * 24_990);
  });

  it("el «por mes» usa 30 días FIJOS", () => {
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 2 });
    expect(c[0]!.porMesClp).toBe(34_990);
    expect(c[2]!.porMesClp).toBe(Math.round((74_990 / 90) * 30));
  });

  it("el costo por conversación sale del total del período", () => {
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 2 });
    expect(c[2]!.porConversacionClp).toBe(Math.round(74_990 / 180));
  });

  it("con cero conversaciones no divide por cero", () => {
    for (const x of costoPorPlan({ planes: PLANES, conversacionesPorDia: 0 })) {
      expect(Number.isFinite(x.porConversacionClp), x.code).toBe(true);
      expect(x.recargas, x.code).toBe(0);
    }
  });

  it("un plan sin recarga que NO cubre el período no dice «te alcanza»", () => {
    // El defecto de la primera versión: `alcanzaSolo` miraba si había recargas que sumar en vez
    // de si los créditos incluidos cubrían el período. Un plan sin recarga salía «suficiente».
    const sinRecarga = [{ ...PLANES[0]!, recarga: null }];
    const c = costoPorPlan({ planes: sinRecarga, conversacionesPorDia: 50 });
    expect(c[0]!.alcanzaSolo).toBe(false);
    expect(c[0]!.recargas).toBe(0);
    expect(c[0]!.totalDelPeriodoClp).toBe(34_990);
  });
});

describe("qué plan sugerir", () => {
  it("el más barato POR MES", () => {
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 2 });
    expect(planSugerido(c)!.code).toBe("conversia_creditos_trimestral");
  });

  it("y se decide por el número, no por el supuesto de que el trimestral siempre gana", () => {
    const c = costoPorPlan({ planes: PLANES, conversacionesPorDia: 30 });
    expect(planSugerido(c)!.porMesClp).toBe(Math.min(...c.map((x) => x.porMesClp)));
  });

  it("ante empate gana el período MÁS CORTO: compromete menos plata", () => {
    const empatados = [
      { ...PLANES[2]!, priceClp: 90_000, recarga: null },
      { ...PLANES[0]!, priceClp: 30_000, recarga: null },
    ];
    expect(planSugerido(costoPorPlan({ planes: empatados, conversacionesPorDia: 1 }))!.periodDays).toBe(30);
  });

  it("sin planes no sugiere nada", () => {
    expect(planSugerido([])).toBeNull();
  });
});

describe("la pantalla", () => {
  const src = sinComentarios(readFileSync(join(__dirname, "..", "app", "precios", "calculadora.tsx"), "utf8"));

  it("no escribe ningún precio: todos llegan del catálogo", () => {
    // Un precio escrito en el componente se desincroniza del catálogo y entonces la calculadora
    // miente con total seguridad.
    for (const n of ["34990", "69990", "74990", "24990", "34.990", "74.990"]) {
      expect(src, `la calculadora no puede traer ${n}`).not.toContain(n);
    }
  });

  it("tampoco los extremos del deslizador: salen del catálogo", () => {
    // Un `max={30}` escrito a mano es un deslizador que sigue llegando hasta donde ya no
    // vendemos aunque el catálogo cambie.
    expect(src).toContain("arranqueDelDeslizador");
    expect(src).toContain("max={tope}");
    expect(src).not.toMatch(/max=\{\s*\d/);
  });

  it("pregunta por CLIENTES, no por mensajes", () => {
    // La unidad de la pregunta tiene que ser la del cobro. Al revés, la página cuadruplica el
    // consumo de cualquiera.
    expect(src).toContain("conversacionesPorDia:");
    expect(src).not.toMatch(/mensajesPorDia/);
    expect(src).toMatch(/Clientes que te escriben al d[íi]a/);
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
    expect(src).toMatch(/\$\{c\.recargas\} recarga/);
  });
});
