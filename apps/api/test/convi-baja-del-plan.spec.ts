import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AssistantService } from "../src/assistant/assistant.service";
import {
  decidirEscalamiento,
  mensajeDeEscalamiento,
  MOTIVOS_SIN_DIAGNOSTICO,
  severidadDelMotivo,
  TEXTO_DEL_MOTIVO,
} from "../src/assistant/escalamiento";

/**
 * DAR DE BAJA EL PLAN.
 *
 * Caso real con IA (3-dic-2026): el dueño escribió «quiero dar de baja el servicio, ¿cómo lo
 * hago?» y Convi entendió que quería BORRAR un servicio del catálogo: «necesito que me confirmes
 * el nombre del servicio que deseas eliminar». Convi no tenía ninguna instrucción para cancelar
 * el plan, y la página pública promete: «No hay contrato ni plazo mínimo. Nos escribes y damos de
 * baja tu plan: tu cuenta sigue activa hasta el fin del período que ya pagaste y no se cobra nada
 * más.» O sea que el dueño se quedaba sin la única salida que le prometimos.
 */

const src = readFileSync(join(__dirname, "..", "src", "assistant", "assistant.service.ts"), "utf8").replace(/\r\n/g, "\n");

const prompt = (() => {
  const svc = new AssistantService({} as never, {} as never);
  return (svc as unknown as { systemPrompt(c: unknown, o: boolean, r?: string): string }).systemPrompt(
    (svc as unknown as { minimalContext(): unknown }).minimalContext(),
    true,
    "/inicio",
  );
})();

describe("la baja del plan es un motivo de la lista cerrada", () => {
  it("escala SIN diagnosticar: lo pidió con sus palabras, no hay nada que revisar", () => {
    expect(MOTIVOS_SIN_DIAGNOSTICO).toContain("baja_del_plan");
    expect(decidirEscalamiento({ motivo: "baja_del_plan", consultado: [] })).toMatchObject({ escala: true, motivo: "baja_del_plan" });
  });

  it("es urgente: una baja sin procesar antes de la renovación es un cobro a quien pidió no seguir", () => {
    expect(severidadDelMotivo("baja_del_plan")).toBe("critical");
  });

  it("el esquema de la herramienta le dice al modelo qué código usar", () => {
    expect(src).toMatch(/Si pide dar de baja \(cancelar\) su plan de Conversia: baja_del_plan/);
  });
});

describe("lo que se le dice al dueño es la política pública, y nada más", () => {
  const texto = mensajeDeEscalamiento({ motivo: "baja_del_plan", codigo: "CV-482913", consultado: [], sla: null });

  it("sin contrato ni plazo mínimo, activa hasta el fin de lo pagado, y no se cobra nada más", () => {
    expect(texto).toMatch(/no hay contrato ni plazo mínimo/i);
    expect(texto).toMatch(/sigue activa hasta el fin del período que ya pagaste/);
    expect(texto).toMatch(/no se te cobra nada más/);
    expect(texto).toContain("CV-482913");
  });

  it("no afirma que ya quedó dada de baja: la confirma el equipo", () => {
    expect(TEXTO_DEL_MOTIVO.baja_del_plan).toMatch(/desde que lo confirmen/);
    expect(texto).not.toMatch(/ya (est[áa]|qued[óo]) dad[oa] de baja|cancel[ée] tu plan/i);
  });
});

describe("el prompt distingue el PLAN de un servicio del catálogo", () => {
  it("las frases de baja apuntan al plan salvo que nombre un servicio, y si es ambiguo pregunta", () => {
    const i = prompt.indexOf("DAR DE BAJA:");
    expect(i, "falta la regla de la baja del plan en el prompt").toBeGreaterThanOrEqual(0);
    const regla = prompt.slice(i, i + 700);
    for (const frase of ["dar de baja", "cancelar mi plan", "darme de baja", "no quiero seguir"]) {
      expect(regla, `la regla no reconoce «${frase}»`).toContain(frase);
    }
    expect(regla).toMatch(/PLAN de Conversia, no de un servicio/);
    expect(regla).toMatch(/salvo que nombre un servicio/);
    expect(regla).toMatch(/preguntalo en una frase corta/);
  });

  it("para el plan: explica la política y escala con baja_del_plan EN ESA MISMA respuesta", () => {
    const i = prompt.indexOf("DAR DE BAJA:");
    const regla = prompt.slice(i, i + 700);
    expect(regla).toMatch(/no hay contrato ni plazo minimo/);
    expect(regla).toMatch(/fin del periodo que ya pago/);
    expect(regla).toMatch(/no se cobra nada mas/);
    expect(regla).toMatch(/en esa MISMA respuesta llama escalarAHumano con motivo baja_del_plan/);
  });

  it("la lista cerrada del prompt la incluye", () => {
    const i = prompt.indexOf("CUANDO SE ESCALA");
    expect(prompt.slice(i, i + 800)).toMatch(/pidan dar de baja su plan/);
  });
});
