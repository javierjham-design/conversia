import { describe, expect, it } from "vitest";
import { modeloDelSimulador } from "../src/agents/agent-test";

/**
 * EL DEFECTO (10-dic-2026): el probador del editor de agentes ignoraba el modelo guardado en
 * la config del agente y corría siempre el de la organización o el por defecto. Un agente
 * publicado con gpt-4o se probaba con gpt-4o-mini, y lo medido no era lo que atiende.
 * La precedencia tiene que ser la del worker: agente > organización > por defecto.
 */
describe("probador: modelo del agente", () => {
  it("usa el modelo de la config del agente cuando existe", () => {
    expect(modeloDelSimulador({ model: "gpt-4o" }, { model: "gpt-4o-mini" }, "gpt-4o-mini")).toBe("gpt-4o");
  });

  it("si el agente no trae modelo, cae al de la organización", () => {
    expect(modeloDelSimulador({}, { model: "gpt-4.1-mini" }, "gpt-4o-mini")).toBe("gpt-4.1-mini");
    expect(modeloDelSimulador(null, { model: "gpt-4.1-mini" }, "gpt-4o-mini")).toBe("gpt-4.1-mini");
  });

  it("sin agente ni organización, el por defecto del entorno", () => {
    expect(modeloDelSimulador(undefined, undefined, "gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(modeloDelSimulador({}, {}, "gpt-4o-mini")).toBe("gpt-4o-mini");
  });

  it("un modelo vacío o que no es texto no cuenta", () => {
    expect(modeloDelSimulador({ model: "" }, { model: "gpt-4.1-mini" }, "gpt-4o-mini")).toBe("gpt-4.1-mini");
    expect(modeloDelSimulador({ model: "   " }, null, "gpt-4o-mini")).toBe("gpt-4o-mini");
    expect(modeloDelSimulador({ model: 42 }, null, "gpt-4o-mini")).toBe("gpt-4o-mini");
  });
});
