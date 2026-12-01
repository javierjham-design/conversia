import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AUTO_RECARGA_DEFAULTS,
  CREDITOS_POR_CONVERSACION_POR_DEFECTO,
  MAX_RECARGAS_MES,
  RECARGAS_POR_DEFECTO,
  costoFijoDelPeriodo,
  gananciaSobreCostoPct,
  topeMensualPorDefecto,
} from "@conversia/agents";

/**
 * CATÁLOGO v3 — EL CATÁLOGO ES EXACTAMENTE LO QUE DECIDIÓ EL DUEÑO.
 *
 * **El catálogo quedó CERRADO el 30-nov-2026.** Son tres planes prepagados —Mensual $34.990,
 * Bimestral $69.990, Trimestral $74.990— y, para cada uno, SU recarga de 400 créditos. No hay
 * packs de volumen y no se agregan planes después. Este test lo exige literalmente: un cuarto
 * plan, un pack, o una recarga que no pertenezca a ningún plan, y se cae.
 *
 * El criterio del precio es que **la pauta de Meta se recupere dentro del primer mes**. Con un
 * mensual de $24.990 no ocurría a ningún precio (el primer pago dejaba $15.918 y un cliente
 * cuesta ~$45.000 de publicidad), así que el primer pago se separó del precio mensual: el
 * trimestral prepagado es el plan por defecto. La regla de ganancia de 300% sobre costo sigue
 * siendo el PISO, no la generadora del precio.
 *
 * TRES COSAS QUE ESTE ARCHIVO CUIDA Y NO SE VEN A SIMPLE VISTA:
 *
 *  1. **El costo fijo es por MES de servicio.** Un plan de 90 días carga tres, no uno.
 *     Contarlo una vez hacía parecer que el trimestral deja 418% —igual que el mensual—
 *     cuando deja 297%. Y es justo el plan destacado, o sea el que más se va a vender.
 *  2. **La excepción al piso tiene que estar DECLARADA.** El trimestral queda bajo el 300% a
 *     propósito y con la autorización del dueño, pero solo vale si el catálogo lo dice con su
 *     `motivo`. Un piso que se baja sin dejar rastro no es una decisión, es un descuido.
 *  3. **La cuenta del test y la del servidor son la MISMA función.** El test lleva su propia
 *     fórmula a propósito (verificación independiente del catálogo), y hay una prueba que
 *     compara las dos para cada fila: si alguien cambia una y no la otra, se entera acá y no
 *     cuando el super admin acepte un precio que el test habría rechazado.
 *
 * Los precios se editan en `packages/database/seeds/creditos-catalogo.json`.
 */

interface Recarga {
  code: string;
  name: string;
  creditos: number;
  priceClp: number;
  priceUsd: number;
}

interface PlanDelCatalogo {
  code: string;
  name: string;
  priceClp: number;
  priceUsd: number;
  order: number;
  creditos: number;
  periodoDias?: number;
  esPlanBase?: boolean;
  destacado?: boolean;
  trial?: boolean;
  regaloBienvenida?: number;
  excepcionPiso?: { minimoPct: number; motivo: string };
  recarga?: Recarga;
}

const catalogo = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "seeds", "creditos-catalogo.json"), "utf-8"),
) as {
  supuestos: {
    costoPorCreditoClp: number;
    comisionFlowPct: number;
    costoFijoPorClienteClp: number;
    ivaPct: number;
    creditosPorConversacion: number;
    gananciaMinimaPct: number;
  };
  planes: PlanDelCatalogo[];
  packs: unknown[];
  packsEliminados: { creditos: number[] };
  recargaAutomatica: { recargasPorDefecto: number; recargasMaximas: number; umbralCreditos: number };
};

const S = catalogo.supuestos;

/** Los planes que se PAGAN, en orden de período. La prueba no es uno de ellos. */
const dePago = (): PlanDelCatalogo[] =>
  catalogo.planes.filter((p) => p.priceClp > 0).sort((a, b) => (a.periodoDias ?? 0) - (b.periodoDias ?? 0));

const porCodigo = (code: string): PlanDelCatalogo => {
  const p = catalogo.planes.find((x) => x.code === code);
  if (!p) throw new Error(`el catálogo ya no tiene el plan ${code}`);
  return p;
};

const mensual = () => porCodigo("conversia_creditos_base");
const bimestral = () => porCodigo("conversia_creditos_bimestral");
const trimestral = () => porCodigo("conversia_creditos_trimestral");

/**
 * El cliente de referencia de la calibración: Digital-Dent, septiembre-2026. El consumo es un
 * hecho medido, no un supuesto — por eso los tramos se escriben acá y se comprueba que sumen
 * las 3.042 respuestas y los 3.172 créditos reales.
 */
const SEPTIEMBRE_DIGITAL_DENT = {
  tramos: [
    { respuestas: 2926, creditosCadaUna: 1 },
    { respuestas: 102, creditosCadaUna: 2 },
    { respuestas: 14, creditosCadaUna: 3 },
  ],
  respuestas: 3042,
  creditos: 3172,
  conversaciones: 727,
};

/** Neto (sin IVA) de un precio con IVA incluido. */
function neto(precioConIva: number): number {
  return precioConIva / (1 + S.ivaPct / 100);
}

/**
 * Ganancia sobre el costo, en %: cuántas veces recuperamos lo que gastamos. Fórmula propia, a
 * propósito: es la verificación independiente del catálogo. Una prueba más abajo la compara
 * con la del servidor para cada fila.
 */
function gananciaSobreCosto(precioConIva: number, creditos: number, costoFijo = 0): number {
  const ingresoNeto = neto(precioConIva);
  const costo = creditos * S.costoPorCreditoClp + precioConIva * (S.comisionFlowPct / 100) + costoFijo;
  return ((ingresoNeto - costo) / costo) * 100;
}

/** Meses de servicio que cubre un plan: el costo fijo se paga por cada uno. */
const mesesDelPlan = (p: PlanDelCatalogo) => (p.periodoDias ?? 30) / 30;

/** Ganancia de un PLAN, con el fijo multiplicado por los meses de su período. */
const gananciaDelPlan = (p: PlanDelCatalogo) =>
  gananciaSobreCosto(p.priceClp, p.creditos, S.costoFijoPorClienteClp * mesesDelPlan(p));

/** El piso que le toca a un plan: el general, o el de su excepción si la declara. */
const pisoDelPlan = (p: PlanDelCatalogo) => p.excepcionPiso?.minimoPct ?? S.gananciaMinimaPct;

/**
 * Cuánto puede SUBIR el costo del crédito, en %, antes de que este plan rompa SU piso.
 *
 * Se despeja de la misma fórmula: `(neto − costo) / costo = piso` ⇒ `costo = neto / (1+piso)`.
 * Lo que no son créditos (la comisión de la pasarela y el fijo por mes) está fijo, así que lo
 * que queda para créditos es la diferencia.
 *
 * Es el número que dice si un precio tiene aire o está al límite, sin tener que tantear.
 */
function colchonDeCosto(p: PlanDelCatalogo): number {
  const costoMaximo = neto(p.priceClp) / (1 + pisoDelPlan(p) / 100);
  const queNoSonCreditos = p.priceClp * (S.comisionFlowPct / 100) + S.costoFijoPorClienteClp * mesesDelPlan(p);
  const porCreditoMaximo = (costoMaximo - queNoSonCreditos) / p.creditos;
  return (porCreditoMaximo / S.costoPorCreditoClp - 1) * 100;
}

describe("el catálogo son TRES planes prepagados y nada más", () => {
  it("exactamente tres planes de pago, con el precio, los créditos y el período decididos", () => {
    expect(dePago().map((p) => [p.code, p.name, p.priceClp, p.creditos, p.periodoDias])).toEqual([
      ["conversia_creditos_base", "Mensual", 34_990, 400, 30],
      ["conversia_creditos_bimestral", "Bimestral", 69_990, 800, 60],
      ["conversia_creditos_trimestral", "Trimestral", 74_990, 1200, 90],
    ]);
  });

  it("el plan de $24.990 ya NO existe como plan", () => {
    // «$24.990» sobrevive SOLO como precio de la recarga del trimestral y como argumento
    // comercial («el trimestral sale a menos de $25.000 al mes»). Si vuelve a aparecer como
    // plan, la portada y los anuncios vuelven a prometer un precio que no se cobra.
    expect(dePago().some((p) => p.priceClp === 24_990)).toBe(false);
  });

  it("el mensual conserva el código `..._base` (hay suscripciones vivas apuntando ahí)", () => {
    // Renombrar el código dejaría a las suscripciones existentes sin plan. Lo que cambia es el
    // precio y los créditos, no la llave.
    expect(mensual().esPlanBase).toBe(true);
  });

  it("el trimestral es el plan DESTACADO, y es el único", () => {
    expect(trimestral().destacado).toBe(true);
    expect(catalogo.planes.filter((p) => p.destacado)).toHaveLength(1);
  });

  it("la prueba regala 200 créditos y no incluye saldo", () => {
    const trial = catalogo.planes.find((p) => p.trial);
    expect(trial).toMatchObject({ code: "conversia_creditos_trial", priceClp: 0, creditos: 0, regaloBienvenida: 200 });
    expect(catalogo.planes.filter((p) => p.trial)).toHaveLength(1);
  });

  it("NO hay packs de volumen: el catálogo está cerrado", () => {
    // El dueño lo cerró el 30-nov. Un pack acá vuelve a abrir el descuento por volumen, que
    // premia justo al cliente que más cuesta: es la razón por la que se eliminaron dos veces.
    expect(catalogo.packs).toEqual([]);
  });

  it("los CUATRO packs del 29-oct quedaron en la lista de eliminados", () => {
    for (const c of [420, 880, 1850, 2900]) {
      expect(catalogo.packsEliminados.creditos, `el pack de ${c} créditos puede reaparecer`).toContain(c);
    }
  });

  it("ningún tamaño eliminado volvió como plan ni como recarga", () => {
    const vivos = [
      ...catalogo.planes.map((p) => p.creditos),
      ...catalogo.planes.flatMap((p) => (p.recarga ? [p.recarga.creditos] : [])),
    ];
    for (const c of catalogo.packsEliminados.creditos) {
      expect(vivos, `el tamaño de ${c} créditos volvió al catálogo`).not.toContain(c);
    }
  });

  it("ya no existe el bloque de bonos: sin packs no hay nada que bonificar", () => {
    expect(catalogo).not.toHaveProperty("packsBono");
  });
});

describe("cada plan trae SU recarga de 400 créditos", () => {
  it("los tres planes de pago tienen recarga, y es una sola de 400", () => {
    // La recarga vive DENTRO del plan a propósito: así el catálogo no puede tener una recarga
    // sin plan (nadie la podría comprar) ni un plan sin recarga (su cliente se queda sin nada
    // que comprar cuando se le acaben los créditos, con la tarjeta puesta y el bot mudo).
    for (const p of dePago()) {
      expect(p.recarga, `el plan ${p.code} no tiene recarga`).toBeTruthy();
      expect(p.recarga!.creditos, `la recarga de ${p.code} no es de 400`).toBe(400);
    }
    expect(dePago()).toHaveLength(3);
  });

  it("la recarga cuesta $34.990 en mensual y bimestral, y $24.990 en trimestral", () => {
    expect(mensual().recarga!.priceClp).toBe(34_990);
    expect(bimestral().recarga!.priceClp).toBe(34_990);
    expect(trimestral().recarga!.priceClp).toBe(24_990);
  });

  it("los códigos de las recargas son únicos y distintos de los de los planes", () => {
    const codigos = dePago().map((p) => p.recarga!.code);
    expect(new Set(codigos).size).toBe(codigos.length);
    for (const c of codigos) expect(catalogo.planes.some((p) => p.code === c)).toBe(false);
  });

  it("la recarga del trimestral es la BARATA: es el argumento para elegirlo", () => {
    // Si dejara de serlo, el discurso de venta («y si se te acaban antes, la recarga te sale
    // $24.990 en vez de $34.990») pasa a ser falso en la página y en el bot vendedor.
    expect(trimestral().recarga!.priceClp).toBeLessThan(mensual().recarga!.priceClp);
  });
});

describe("el piso de ganancia de 300%", () => {
  it("el mensual y el bimestral lo cumplen por derecho propio", () => {
    expect(gananciaDelPlan(mensual())).toBeGreaterThanOrEqual(S.gananciaMinimaPct);
    expect(gananciaDelPlan(bimestral())).toBeGreaterThanOrEqual(S.gananciaMinimaPct);
    expect(mensual().excepcionPiso).toBeUndefined();
    expect(bimestral().excepcionPiso).toBeUndefined();
  });

  it("el trimestral queda BAJO el piso general, y por eso necesita la excepción", () => {
    // 297%. Que esté bajo el piso no es un accidente que haya que tapar: es el dato que hace
    // que la excepción tenga que existir y estar firmada.
    const g = gananciaDelPlan(trimestral());
    expect(g).toBeLessThan(S.gananciaMinimaPct);
    expect(Math.round(g)).toBe(297);
  });

  it("la excepción del trimestral está DECLARADA con su motivo, y él la cumple", () => {
    const e = trimestral().excepcionPiso;
    expect(e, "el trimestral quedó bajo el piso sin excepción declarada").toBeTruthy();
    expect(e!.minimoPct).toBe(290);
    expect(e!.motivo.length, "una excepción sin motivo escrito no es una decisión").toBeGreaterThan(30);
    expect(gananciaDelPlan(trimestral())).toBeGreaterThanOrEqual(e!.minimoPct);
  });

  it("NINGÚN otro plan puede traer una excepción al piso", () => {
    // La excepción es una sola y es del trimestral. Si mañana aparece otra, es que el piso se
    // está usando como sugerencia.
    expect(catalogo.planes.filter((p) => p.excepcionPiso).map((p) => p.code)).toEqual([
      "conversia_creditos_trimestral",
    ]);
  });

  it("las TRES recargas cumplen el piso con holgura (no cargan costo fijo)", () => {
    for (const p of dePago()) {
      const g = gananciaSobreCosto(p.recarga!.priceClp, p.recarga!.creditos);
      expect(g, `la recarga de ${p.code} deja ${Math.round(g)}%`).toBeGreaterThanOrEqual(S.gananciaMinimaPct);
    }
  });

  it("el fijo se cobra por MES: contarlo una vez miente justo en el plan destacado", () => {
    // Esta es la prueba que caza el error. Con el fijo contado una sola vez, el trimestral
    // parece dejar 610% —el doble de holgado que el mensual— y la excepción al piso parecería
    // innecesaria. Medido bien deja 297%: está BAJO el piso general.
    const malMedido = gananciaSobreCosto(trimestral().priceClp, trimestral().creditos, S.costoFijoPorClienteClp);
    expect(Math.round(malMedido)).toBe(610);
    expect(Math.round(gananciaDelPlan(trimestral()))).toBe(297);
    expect(S.costoFijoPorClienteClp * mesesDelPlan(trimestral())).toBe(S.costoFijoPorClienteClp * 3);
    // Y no es un detalle del trimestral: el bimestral también paga dos meses de fijo.
    expect(Math.round(gananciaSobreCosto(bimestral().priceClp, bimestral().creditos, S.costoFijoPorClienteClp))).toBe(
      650,
    );
  });

  it("el trimestral es el que queda más al límite: el primero a revisar si sube el costo", () => {
    const porPlan = dePago().map((p) => gananciaDelPlan(p) - pisoDelPlan(p));
    expect(Math.min(...porPlan)).toBe(gananciaDelPlan(trimestral()) - pisoDelPlan(trimestral()));
  });

  it("el COLCHÓN de cada plan está medido: el trimestral aguanta ~11% y los otros ~200%", () => {
    // No es un requisito, es saber cuánto aguanta el catálogo antes de haber que recalibrarlo,
    // con un número en vez de a ojo. Y el número dice algo incómodo que conviene tener a la
    // vista: el plan DESTACADO —el que más se va a vender— es el único sin holgura. Si el
    // costo del crédito sube más de ~11%, el trimestral rompe incluso su piso rebajado de
    // 290% y hay que subirlo de precio o bajarle los créditos. Los otros dos aguantan que el
    // crédito cueste el triple.
    //
    // Si alguien cambia un precio, estos números se mueven y el test lo dice.
    const colchon = Object.fromEntries(dePago().map((p) => [p.code, Math.round(colchonDeCosto(p))]));
    expect(colchon).toEqual({
      conversia_creditos_base: 200,
      conversia_creditos_bimestral: 200,
      conversia_creditos_trimestral: 11,
    });
    // El del trimestral es el más chico, y por mucho: es el primero a revisar siempre.
    expect(colchon.conversia_creditos_trimestral).toBeLessThan(colchon.conversia_creditos_base / 10);
    // Pero no es razonante: aguanta una subida real, no un redondeo.
    expect(colchon.conversia_creditos_trimestral).toBeGreaterThan(10);
  });

  it("las recargas sí tienen holgura de sobra: aguantan que el crédito cueste el triple", () => {
    const original = S.costoPorCreditoClp;
    try {
      (S as { costoPorCreditoClp: number }).costoPorCreditoClp = original * 3;
      for (const p of dePago()) {
        const g = gananciaSobreCosto(p.recarga!.priceClp, p.recarga!.creditos);
        expect(g, `la recarga de ${p.code} se cae del piso`).toBeGreaterThanOrEqual(S.gananciaMinimaPct);
      }
    } finally {
      (S as { costoPorCreditoClp: number }).costoPorCreditoClp = original;
    }
  });
});

describe("la cuenta del test y la del SERVIDOR son la misma", () => {
  it("`gananciaSobreCostoPct` del servidor coincide con la fórmula de este test, fila por fila", () => {
    // Las dos implementaciones existen a propósito (una verifica a la otra), pero tienen que
    // dar lo mismo. Si se separan, el super admin acepta un precio que este test rechazaría.
    for (const p of dePago()) {
      const mia = gananciaDelPlan(p);
      const suya = gananciaSobreCostoPct({
        precioClp: p.priceClp,
        creditos: p.creditos,
        costoFijoClp: costoFijoDelPeriodo(S, p.periodoDias ?? 30),
        s: S,
      });
      expect(suya, `${p.code}: el test dice ${mia.toFixed(2)}% y el servidor ${suya.toFixed(2)}%`).toBeCloseTo(mia, 6);

      const r = p.recarga!;
      expect(gananciaSobreCostoPct({ precioClp: r.priceClp, creditos: r.creditos, s: S })).toBeCloseTo(
        gananciaSobreCosto(r.priceClp, r.creditos),
        6,
      );
    }
  });

  it("`costoFijoDelPeriodo` cobra un fijo por mes de servicio", () => {
    expect(costoFijoDelPeriodo(S, 30)).toBe(S.costoFijoPorClienteClp);
    expect(costoFijoDelPeriodo(S, 60)).toBe(S.costoFijoPorClienteClp * 2);
    expect(costoFijoDelPeriodo(S, 90)).toBe(S.costoFijoPorClienteClp * 3);
  });
});

describe("la calibración: el cliente de referencia paga ~$200.000 al mes", () => {
  it("los tramos de septiembre suman las respuestas y los créditos medidos", () => {
    const r = SEPTIEMBRE_DIGITAL_DENT.tramos.reduce((a, t) => a + t.respuestas, 0);
    const c = SEPTIEMBRE_DIGITAL_DENT.tramos.reduce((a, t) => a + t.respuestas * t.creditosCadaUna, 0);
    expect(r).toBe(SEPTIEMBRE_DIGITAL_DENT.respuestas);
    expect(c).toBe(SEPTIEMBRE_DIGITAL_DENT.creditos);
  });

  it("con el trimestral, ese consumo cuesta entre $175.000 y $200.000 al mes", () => {
    const t = trimestral();
    const porMes = t.priceClp / mesesDelPlan(t); // 24.997
    const incluidosPorMes = t.creditos / mesesDelPlan(t); // 400
    const faltan = SEPTIEMBRE_DIGITAL_DENT.creditos - incluidosPorMes;
    const recargas = Math.ceil(faltan / t.recarga!.creditos);
    const total = porMes + recargas * t.recarga!.priceClp;
    expect(recargas).toBe(7);
    expect(Math.round(total)).toBe(199_927);
    expect(total).toBeGreaterThanOrEqual(175_000);
    expect(total).toBeLessThanOrEqual(200_000);
  });

  it("el trimestral sale a menos de $25.000 al mes, pero NUNCA a $24.990", () => {
    // Es el argumento comercial y la trampa a la vez: «menos de $25.000» es verdad, «$24.990»
    // es el precio de un plan que ya no existe. La web tiene prohibido escribir esa cifra.
    const porMes = trimestral().priceClp / mesesDelPlan(trimestral());
    expect(porMes).toBeLessThan(25_000);
    expect(porMes).not.toBe(24_990);
    expect(Math.round(porMes)).toBe(24_997);
  });

  it("el trimestral ahorra $29.980 frente a pagar tres meses sueltos", () => {
    expect(3 * mensual().priceClp - trimestral().priceClp).toBe(29_980);
  });

  it("el TRIMESTRAL es el más barato por mes: es el único que de verdad descuenta", () => {
    const porMes = dePago().map((p) => p.priceClp / mesesDelPlan(p));
    expect(Math.min(...porMes)).toBe(trimestral().priceClp / mesesDelPlan(trimestral()));
  });

  it("el BIMESTRAL es un señuelo: por mes cuesta lo mismo que el mensual, no menos", () => {
    // Decisión del dueño (§1): el bimestral existe para que se vea que por $5.000 más que él
    // el trimestral trae un mes y 400 créditos extra. NO es un descuento — de hecho sale $10
    // más caro que pagar dos períodos mensuales ($69.990 contra $69.980). Está escrito acá
    // para que nadie lo «arregle» creyendo que es un error de tipeo, y para que la página de
    // precios no lo anuncie nunca como ahorro.
    expect(bimestral().priceClp - 2 * mensual().priceClp).toBe(10);
    const porMesBimestral = bimestral().priceClp / mesesDelPlan(bimestral());
    expect(porMesBimestral).toBeGreaterThan(mensual().priceClp);
    expect(porMesBimestral - mensual().priceClp).toBeLessThan(10);
  });
});

describe("la recarga automática: tope de 2, techo de 10", () => {
  it("el default y el techo son los que dice el catálogo", () => {
    expect(RECARGAS_POR_DEFECTO).toBe(catalogo.recargaAutomatica.recargasPorDefecto);
    expect(MAX_RECARGAS_MES).toBe(catalogo.recargaAutomatica.recargasMaximas);
    expect(AUTO_RECARGA_DEFAULTS.umbralCreditos).toBe(catalogo.recargaAutomatica.umbralCreditos);
  });

  it("el default son DOS recargas, no diez", () => {
    // Diez recargas de fábrica son hasta $349.900 al mes cobrados a una tarjeta sin que nadie
    // los mire, al cliente que no sabe que la pantalla existe. El que necesita siete las sube
    // a mano y el aviso de tope alcanzado se lo pide.
    expect(RECARGAS_POR_DEFECTO).toBe(2);
    expect(MAX_RECARGAS_MES).toBeGreaterThan(RECARGAS_POR_DEFECTO);
  });

  it("el tope por defecto depende del PLAN, porque cada recarga tiene su precio", () => {
    expect(topeMensualPorDefecto(mensual().recarga!.priceClp)).toBe(69_980);
    expect(topeMensualPorDefecto(bimestral().recarga!.priceClp)).toBe(69_980);
    expect(topeMensualPorDefecto(trimestral().recarga!.priceClp)).toBe(49_980);
  });

  it("ya no existe un tope en pesos escrito en el catálogo", () => {
    // Era un único número para todos los planes: los mismos $249.900 autorizaban nueve cobros
    // en un plan y diez en otro.
    expect(catalogo.recargaAutomatica).not.toHaveProperty("topeMensualClp");
    expect(AUTO_RECARGA_DEFAULTS).not.toHaveProperty("topeMensualClp");
  });

  it("el tope por defecto nunca pasa del techo que acepta el servidor", () => {
    for (const p of dePago()) {
      expect(topeMensualPorDefecto(p.recarga!.priceClp)).toBeLessThanOrEqual(
        MAX_RECARGAS_MES * p.recarga!.priceClp,
      );
    }
  });
});

describe("lo que el cliente recibe por su plata", () => {
  it("el catálogo y el estimador del panel usan EL MISMO costo por conversación", () => {
    // Si se separan, la página de precios promete una cantidad de conversaciones y el medidor
    // de adentro otra, para el mismo saldo. Ya pasó una vez (#576).
    expect(S.creditosPorConversacion).toBe(CREDITOS_POR_CONVERSACION_POR_DEFECTO);
  });

  it("es el valor MEDIDO en septiembre, redondeado hacia arriba", () => {
    const medido = SEPTIEMBRE_DIGITAL_DENT.creditos / SEPTIEMBRE_DIGITAL_DENT.conversaciones; // 4,36
    expect(S.creditosPorConversacion).toBeGreaterThanOrEqual(medido);
    expect(S.creditosPorConversacion).toBeLessThan(medido + 0.5);
  });

  it("los planes rinden ~89, ~178 y ~267 conversaciones", () => {
    expect(dePago().map((p) => Math.round(p.creditos / S.creditosPorConversacion))).toEqual([89, 178, 267]);
  });

  it("cada recarga rinde ~89 conversaciones", () => {
    for (const p of dePago()) {
      expect(Math.round(p.recarga!.creditos / S.creditosPorConversacion)).toBe(89);
    }
  });

  it("la prueba gratis rinde ~44 conversaciones", () => {
    const trial = catalogo.planes.find((p) => p.trial)!;
    expect(Math.round((trial.regaloBienvenida ?? 0) / S.creditosPorConversacion)).toBe(44);
  });

  it("los créditos crecen en proporción al período: nadie paga más por recibir menos", () => {
    for (const p of dePago()) {
      expect(p.creditos / mesesDelPlan(p), `${p.code} no da 400 créditos por mes`).toBe(400);
    }
  });
});
