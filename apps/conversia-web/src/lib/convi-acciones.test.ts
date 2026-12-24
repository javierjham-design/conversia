import { describe, expect, it } from "vitest";
import { separarAcciones } from "./convi-acciones";

/**
 * L1 — las propuestas de Convi en el chat. Convi las escribe sin que el dueño esté mirando, así que
 * TIENEN que volver al recargar el historial (a diferencia de una confirmación, que caduca), con el estado
 * que manda el servidor; un tipo que se separe mal desaparece sin ruido.
 */
describe("separarAcciones — propuestas de Convi", () => {
  it("las separa, con «Aplicar» por defecto y abierta si el servidor no dice otra cosa", () => {
    const p = separarAcciones([
      { type: "propuesta", id: "n1", etiqueta: "Corregirlo" },
      { type: "propuesta", id: "n2" },
      { type: "propuesta", id: "n3", estado: "applied" },
      { type: "button", label: "Ver", kind: "interno", payload: "/conversaciones" },
    ]);
    expect(p.propuestas).toEqual([
      { id: "n1", etiqueta: "Corregirlo", estado: "open" },
      { id: "n2", etiqueta: "Aplicar", estado: "open" },
      { id: "n3", etiqueta: "Aplicar", estado: "applied" },
    ]);
    expect(p.botones).toHaveLength(1);
  });
  it("una propuesta sin id no se dibuja, y la misma dos veces se dibuja una", () => {
    expect(separarAcciones([{ type: "propuesta" }, { type: "propuesta", id: "n1" }, { type: "propuesta", id: "n1" }]).propuestas).toHaveLength(1);
  });
  it("no se mezclan con lo que la UI ejecuta sola", () => {
    expect(separarAcciones([{ type: "propuesta", id: "n1" }]).ejecutar).toEqual([]);
  });
});
