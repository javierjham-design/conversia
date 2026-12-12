import { describe, expect, it } from "vitest";
import { estadoDelTope } from "./recarga-tope";

const base = { topeGuardado: 69_980, topeMaximo: 349_900, consent: true, consentEstaEdicion: false };

describe("subir el tope de la recarga automática pide volver a autorizar", () => {
  it("EL DEFECTO: subir el tope con el consentimiento viejo ya NO habilita Guardar", () => {
    const e = estadoDelTope({ ...base, topeNuevo: 139_960 });
    expect(e.subeElTope).toBe(true);
    expect(e.casillaMarcada).toBe(false); // la casilla empieza sin marcar
    expect(e.puedeGuardar).toBe(false);
  });

  it("marcándola en ESTA edición, sí", () => {
    const e = estadoDelTope({ ...base, topeNuevo: 139_960, consentEstaEdicion: true });
    expect(e.casillaMarcada).toBe(true);
    expect(e.puedeGuardar).toBe(true);
  });

  it("bajar el tope o dejarlo igual no pide nada", () => {
    expect(estadoDelTope({ ...base, topeNuevo: 34_990 }).puedeGuardar).toBe(true);
    expect(estadoDelTope({ ...base, topeNuevo: 69_980 }).puedeGuardar).toBe(true);
  });

  it("sobre el techo no se guarda ni con la casilla", () => {
    expect(estadoDelTope({ ...base, topeNuevo: 400_000, consentEstaEdicion: true }).puedeGuardar).toBe(false);
  });

  it("sin ningún consentimiento (primera vez) hace falta marcarla", () => {
    expect(estadoDelTope({ ...base, consent: false, topeNuevo: 69_980 }).puedeGuardar).toBe(false);
  });

  it("mientras no se sabe el tope guardado, no se trata como subida", () => {
    expect(estadoDelTope({ ...base, topeGuardado: null, topeNuevo: 999_999_999, topeMaximo: 0 }).subeElTope).toBe(false);
  });
});
