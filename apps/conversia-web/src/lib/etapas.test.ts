import { describe, expect, it } from "vitest";
import { etapasParaFiltrar, nombreDeEtapa } from "./etapas";

describe("nombreDeEtapa — sin «lead»", () => {
  const casos: [{ code: string; name: string } | null, string][] = [
    [{ code: "new_lead", name: "Nuevo lead" }, "Nuevo contacto"],
    [{ code: "hot_lead", name: "Lead caliente" }, "Interesado"],
    [{ code: "cold_lead", name: "Lead frío" }, "No interesado"],
    [{ code: "schedule", name: "Reserva" }, "Reserva"],
    [{ code: "customer", name: "Cliente" }, "Cliente"],
    // El dueño la renombró: manda su nombre, aunque el código sea uno de fábrica.
    [{ code: "hot_lead", name: "Pidió precio" }, "Pidió precio"],
    // Etapa propia del negocio.
    [{ code: "vip", name: "VIP" }, "VIP"],
    [null, "—"],
  ];
  for (const [etapa, esperado] of casos) {
    it(`${JSON.stringify(etapa)} → ${esperado}`, () => expect(nombreDeEtapa(etapa)).toBe(esperado));
  }
});

describe("etapasParaFiltrar — sin chips de ceros", () => {
  const etapas = [
    { code: "new_lead", count: 3 },
    { code: "hot_lead", count: 0 },
    { code: "customer", count: 1 },
    { code: "cold_lead", count: 0 },
  ];
  it("solo las que tienen clientes", () => {
    expect(etapasParaFiltrar(etapas, "").map((e) => e.code)).toEqual(["new_lead", "customer"]);
  });
  it("la elegida se queda aunque quede en cero (si no, no se podría soltar)", () => {
    expect(etapasParaFiltrar(etapas, "hot_lead").map((e) => e.code)).toEqual(["new_lead", "hot_lead", "customer"]);
  });
  it("todas en cero → ninguna (no hay fila de filtros)", () => {
    expect(etapasParaFiltrar(etapas.map((e) => ({ ...e, count: 0 })), "")).toEqual([]);
  });
});
