import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { explicarProblemaDelPack, problemaDelPack, type SupuestosDeCosto } from "@conversia/agents";
import { leerSupuestosDeCosto } from "../src/platform/supuestos-de-costo";

/**
 * LA PANTALLA DE PAQUETES DEL SUPER ADMIN NO PUEDE VENDER BAJO COSTO.
 *
 * El piso de 300% de ganancia vivía solo en el test del catálogo: protegía los precios que
 * están en el repo y NO los que el dueño escribe a mano en la pantalla. Un cero de más en los
 * créditos, o uno de menos en el precio, y se empieza a vender saldo bajo costo sin que nada
 * lo frene — y los packs que él mismo sacó del catálogo el 28-oct salieron justamente por no
 * cumplir esta regla.
 *
 * Lo que se prueba acá es lo que hace que "la misma cuenta que el test" sea literal: que el
 * endpoint lea los MISMOS supuestos del MISMO archivo, y que con ellos rechace lo que tiene
 * que rechazar.
 *
 * v3 (30-nov-2026) — LA REGLA DE ORDEN CAMBIÓ DE ALCANCE, y conviene entender por qué antes de
 * tocarla. Decía que un pack más caro nunca puede rendir menos créditos por peso, porque si
 * no al cliente le conviene comprar el chico varias veces. Eso supone que el cliente PUEDE
 * elegir. Con el catálogo v3 cada plan tiene su propia recarga y solo puede comprar la suya:
 * las tres son de 400 créditos y la del trimestral cuesta $24.990 contra $34.990, o sea que la
 * más barata rinde más por peso A PROPÓSITO — es el argumento para elegir el trimestral.
 * Aplicada entre planes, la regla rechazaba el catálogo que el dueño acaba de aprobar. Ahora
 * compara solo dentro de la misma bolsa (`planCode`), y los packs legados —que sí son
 * alternativas entre sí— siguen protegidos igual.
 */

interface RecargaJson {
  code: string;
  name: string;
  creditos: number;
  priceClp: number;
}

const catalogo = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "..", "packages", "database", "seeds", "creditos-catalogo.json"), "utf-8"),
) as {
  supuestos: Record<string, number>;
  planes: Array<{ code: string; priceClp: number; recarga?: RecargaJson }>;
  packs: Array<{ code: string; credits: number; priceClp: number }>;
};

describe("los supuestos que usa el endpoint son los del catálogo", () => {
  it("se leen del mismo archivo, campo por campo", () => {
    // Si el endpoint leyera otros supuestos, podría aprobar un precio que el test rechaza (o
    // al revés) y nadie entendería por qué.
    const s = leerSupuestosDeCosto();
    expect(s).not.toBeNull();
    expect(s).toEqual({
      costoPorCreditoClp: catalogo.supuestos.costoPorCreditoClp,
      comisionFlowPct: catalogo.supuestos.comisionFlowPct,
      costoFijoPorClienteClp: catalogo.supuestos.costoFijoPorClienteClp,
      ivaPct: catalogo.supuestos.ivaPct,
      gananciaMinimaPct: catalogo.supuestos.gananciaMinimaPct,
    });
  });

  it("se cachean: es un archivo del repo, no cambia en caliente", () => {
    expect(leerSupuestosDeCosto()).toBe(leerSupuestosDeCosto());
  });
});

describe("qué deja guardar y qué no", () => {
  const s = leerSupuestosDeCosto() as SupuestosDeCosto;

  /** Las tres recargas del catálogo v3, cada una con el plan al que pertenece. */
  const recargas = catalogo.planes
    .filter((p) => p.recarga)
    .map((p) => ({ code: p.recarga!.code, credits: p.recarga!.creditos, priceClp: p.recarga!.priceClp, planCode: p.code }));

  it("hay tres recargas y ninguna pack suelto que validar", () => {
    expect(recargas).toHaveLength(3);
    expect(catalogo.packs).toEqual([]);
  });

  it("las TRES recargas sembradas pasan la validación del endpoint", () => {
    // Si no pasaran, el dueño no podría ni volver a guardar lo que ya está vendido.
    for (const r of recargas) {
      expect(problemaDelPack({ pack: r, otros: recargas, s }), r.code).toBeNull();
    }
  });

  it("la recarga más barata rinde MÁS por peso, y eso ya no es «orden roto»", () => {
    // Es la prueba de que el cambio de alcance era necesario y no una concesión: con la regla
    // vieja, guardar cualquiera de las tres recargas fallaba.
    const porPeso = recargas.map((r) => r.credits / r.priceClp);
    expect(Math.max(...porPeso)).toBeGreaterThan(Math.min(...porPeso));
    const trimestral = recargas.find((r) => r.planCode === "conversia_creditos_trimestral")!;
    expect(trimestral.credits / trimestral.priceClp).toBe(Math.max(...porPeso));
    expect(problemaDelPack({ pack: trimestral, otros: recargas, s })).toBeNull();
  });

  it("un cero de más en los créditos se rechaza, con el precio mínimo en el mensaje", () => {
    const pack = { ...recargas[0], credits: recargas[0].credits * 10 };
    const problema = problemaDelPack({ pack, otros: recargas, s });
    expect(problema).toBe("bajo_el_piso");
    const msg = explicarProblemaDelPack(problema!, pack, s);
    expect(msg).toContain("precio mínimo");
    expect(msg).toContain(`${s.gananciaMinimaPct}%`);
  });

  it("DENTRO de una bolsa, un pack grande que rinde menos por peso se sigue rechazando", () => {
    // Los packs legados no tienen `planCode`: son alternativas entre sí y la trampa original
    // sigue siendo una trampa. Esta es la prueba de que bajar el alcance no apagó la regla.
    const otros = [{ code: "legado-420", credits: 420, priceClp: 24_990 }];
    const pack = { code: "nuevo", credits: 1900, priceClp: 199_900 };
    expect(problemaDelPack({ pack, otros, s })).toBe("orden_roto");
  });

  it("una recarga de OTRO plan no entra en la comparación de orden", () => {
    // El mismo pack trampa, pero declarado como recarga de un plan: no se compara con los
    // legados porque ningún comprador puede elegir entre los dos.
    const otros = [{ code: "legado-420", credits: 420, priceClp: 24_990 }];
    const pack = { code: "nuevo", credits: 1900, priceClp: 199_900, planCode: "conversia_creditos_trimestral" };
    expect(problemaDelPack({ pack, otros, s })).toBeNull();
  });

  it("el piso se sigue aplicando aunque la fila esté sola en su bolsa", () => {
    // Quitar la comparación de orden no puede abrir la puerta por el otro lado: una recarga
    // sola en su plan sigue teniendo que dejar el 300%.
    const pack = { code: "regalada", credits: 400, priceClp: 1_000, planCode: "conversia_creditos_base" };
    expect(problemaDelPack({ pack, otros: [], s })).toBe("bajo_el_piso");
  });
});
