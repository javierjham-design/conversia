import { describe, expect, it } from "vitest";
import { camposDesdeBorrador } from "./borrador-registro";

describe("/registro precarga lo que se escribió en /crear", () => {
  it("con un borrador válido llegan el negocio, el correo y el rubro", () => {
    expect(camposDesdeBorrador({ businessName: " Barbería Don Pepe ", email: "pepe@ejemplo.cl", vertical: "barberia" })).toEqual({
      organizationName: "Barbería Don Pepe",
      email: "pepe@ejemplo.cl",
      vertical: "barberia",
    });
  });

  it("sin borrador (sin token, o venció y el API dio 404) no se precarga nada", () => {
    expect(camposDesdeBorrador(null)).toBeNull();
    expect(camposDesdeBorrador(undefined)).toBeNull();
  });

  it("un borrador ya usado para crear una cuenta no se vuelve a precargar", () => {
    expect(camposDesdeBorrador({ businessName: "X", materialized: true })).toBeNull();
  });

  it("el correo es opcional en /crear: si no lo dejó, queda vacío", () => {
    expect(camposDesdeBorrador({ businessName: "Clínica Sonríe", email: null, vertical: "dental" })?.email).toBe("");
  });
});
