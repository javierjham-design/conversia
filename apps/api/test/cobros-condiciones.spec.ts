import { describe, expect, it } from "vitest";
import {
  AUTO_RECARGA_DEFAULTS,
  COMPRA_MESES_DE_VIGENCIA,
  CREDIT_POLICY_SEED,
  DIAS_DE_AVISO_DE_RENOVACION,
  RECARGAS_POR_DEFECTO,
  parseCreditPolicy,
  vencimientoDeLoComprado,
} from "@conversia/agents";
import { condicionesDeCobro } from "../src/billing/condiciones";

/**
 * Las condiciones que el panel de Cobros le explica al cliente (6-dic-2026) tienen que ser las
 * que el sistema HACE CUMPLIR. Si alguna se escribiera aparte, el día que cambie la regla la
 * pantalla seguiría prometiendo la vieja.
 */
describe("condicionesDeCobro — lo que se promete es lo que se cumple", () => {
  const c = condicionesDeCobro(CREDIT_POLICY_SEED);

  it.each([
    ["lo comprado dura", c.mesesDeLoComprado, COMPRA_MESES_DE_VIGENCIA],
    ["la recarga automática compra bajo", c.umbralRecargaCreditos, AUTO_RECARGA_DEFAULTS.umbralCreditos],
    ["el tope son tantas recargas al mes", c.recargasDelTope, RECARGAS_POR_DEFECTO],
    ["la renovación se avisa con tantos días", c.diasAvisoRenovacion, DIAS_DE_AVISO_DE_RENOVACION],
  ])("%s → la misma constante que la regla", (_q, prometido, regla) => {
    expect(prometido).toBe(regla);
  });

  it("los 12 meses de lo comprado son los que de verdad pone `vencimientoDeLoComprado`", () => {
    const compra = new Date("2026-12-06T15:00:00Z");
    expect(c.mesesDeLoComprado).toBe(12);
    expect(vencimientoDeLoComprado(compra).toISOString()).toBe("2027-12-06T15:00:00.000Z");
  });

  it("la cortesía es la de la POLÍTICA vigente, no un número fijo", () => {
    expect(condicionesDeCobro(CREDIT_POLICY_SEED).graciaCreditos).toBe(100);
    expect(condicionesDeCobro(parseCreditPolicy({ graceCredits: 150 })).graciaCreditos).toBe(150);
  });

  it("los valores de hoy (si cambian, que sea a propósito)", () => {
    expect(c).toEqual({ mesesDeLoComprado: 12, graciaCreditos: 100, umbralRecargaCreditos: 50, recargasDelTope: 2, diasAvisoRenovacion: 10 });
  });
});
