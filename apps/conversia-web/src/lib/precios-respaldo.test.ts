import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BASE_RESPALDO,
  CREDITOS_POR_CONVERSACION_RESPALDO,
  PACKS_RESPALDO,
  PLANES_RESPALDO,
  PRUEBA_RESPALDO_CREDITOS,
} from "./precios-respaldo";

/**
 * UNA SOLA FUENTE DE VERDAD PARA LOS PRECIOS (§1 del encargo del 29-oct).
 *
 * La landing muestra precios de respaldo cuando la llamada al servidor no llega. Ese respaldo
 * es el mismo hecho escrito dos veces, y lo peor de un número duplicado es CUÁNDO se ve:
 * solo cuando algo falla, o sea cuando nadie está mirando. El día que el dueño cambie un
 * precio en el catálogo, la landing seguiría anunciando el viejo a quien tenga mala red.
 *
 * Este test ata los dos lados. Si se cae, no hay que "arreglar el test": hay que copiar el
 * precio nuevo al respaldo.
 */

interface RecargaJson {
  code: string;
  name: string;
  creditos: number;
  priceClp: number;
}

const catalogo = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "..", "packages", "database", "seeds", "creditos-catalogo.json"), "utf-8"),
) as {
  supuestos: { creditosPorConversacion: number };
  planes: Array<{
    code: string;
    name: string;
    priceClp: number;
    creditos: number;
    periodoDias?: number;
    esPlanBase?: boolean;
    destacado?: boolean;
    trial?: boolean;
    regaloBienvenida?: number;
    recarga?: RecargaJson;
  }>;
  packs: unknown[];
};

/** Los planes que se pagan, en orden de período: el mismo orden que muestra la web. */
const dePago = catalogo.planes.filter((p) => p.priceClp > 0).sort((a, b) => (a.periodoDias ?? 0) - (b.periodoDias ?? 0));

describe("el respaldo de la web dice lo mismo que el catálogo", () => {
  it("los TRES planes: código, nombre, precio, créditos y período", () => {
    expect(PLANES_RESPALDO.map((p) => [p.code, p.name, p.priceClp, p.creditos, p.periodDays])).toEqual(
      dePago.map((p) => [p.code, p.name, p.priceClp, p.creditos, p.periodoDias]),
    );
  });

  it("la recarga de cada plan: código, nombre, créditos y precio", () => {
    // El precio de la recarga depende del plan ($34.990 el mensual y el bimestral, $24.990 el
    // trimestral). Si el respaldo se desincroniza, la tarjeta del trimestral promete una
    // recarga a un precio que no es el que se va a cobrar.
    expect(PLANES_RESPALDO.map((p) => [p.recarga.code, p.recarga.name, p.recarga.credits, p.recarga.priceClp])).toEqual(
      dePago.map((p) => [p.recarga!.code, p.recarga!.name, p.recarga!.creditos, p.recarga!.priceClp]),
    );
  });

  it("el plan DESTACADO es el que marca el catálogo, y es uno solo", () => {
    expect(PLANES_RESPALDO.filter((p) => p.highlight).map((p) => p.code)).toEqual(
      catalogo.planes.filter((p) => p.destacado).map((p) => p.code),
    );
    expect(PLANES_RESPALDO.filter((p) => p.highlight)).toHaveLength(1);
  });

  it("el plan de ENTRADA: precio y créditos incluidos", () => {
    const base = catalogo.planes.find((p) => p.esPlanBase)!;
    expect(BASE_RESPALDO.priceClp).toBe(base.priceClp);
    expect(BASE_RESPALDO.creditos).toBe(base.creditos);
  });

  it("los créditos de regalo de la prueba", () => {
    const trial = catalogo.planes.find((p) => p.trial)!;
    expect(PRUEBA_RESPALDO_CREDITOS).toBe(trial.regaloBienvenida);
  });

  it("las recargas del respaldo son EXACTAMENTE las tres de los planes", () => {
    expect(PACKS_RESPALDO.map((r) => r.code)).toEqual(dePago.map((p) => p.recarga!.code));
    expect(PACKS_RESPALDO).toHaveLength(3);
  });

  it("no hay packs de volumen que respaldar: el catálogo está cerrado", () => {
    // Si vuelve a haber packs en el catálogo, este respaldo se queda corto sin avisar y la
    // landing muestra tres recargas donde el catálogo tiene siete productos.
    expect(catalogo.packs).toEqual([]);
  });

  it("ninguna recarga anuncia un bono: las tres son de 400 créditos", () => {
    // El bono comparaba packs de distinto tamaño. Con tres recargas iguales, lo único que
    // cambia es el precio: un "+40%" acá mandaría al cliente a cambiar de plan creyendo que
    // se lleva más créditos.
    for (const r of PACKS_RESPALDO) {
      expect(r).not.toHaveProperty("bonoPct");
      expect(r.credits).toBe(400);
    }
  });

  it("los créditos por conversación del estimador", () => {
    // Si no fueran el mismo número, la landing prometería un alcance distinto del que el
    // cliente va a ver en el medidor del panel.
    expect(CREDITOS_POR_CONVERSACION_RESPALDO).toBe(catalogo.supuestos.creditosPorConversacion);
  });

  it("un plan más largo trae más créditos, nunca menos", () => {
    const creditos = PLANES_RESPALDO.map((p) => p.creditos);
    expect(creditos).toEqual([...creditos].sort((a, b) => a - b));
  });
});
