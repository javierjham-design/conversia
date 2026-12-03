import { describe, expect, it } from "vitest";
import { AssistantService } from "../src/assistant/assistant.service";
import { pasosPendientesEnOrden } from "../src/assistant/setup-logic";
import { buildSetupSteps, EMPTY_SETUP_FACTS } from "../src/onboarding/setup-checklist";

/**
 * Prueba funcional del 3-dic-2026: Convi guardó los datos del negocio, saltó a «conectar
 * WhatsApp», el dueño dijo «eso lo hago después» y Convi se despidió con el profesional, los
 * horarios y el asistente sin hacer. Convi tiene que ver lo que falta EN ORDEN y seguir con lo
 * que sí se puede hacer.
 */
function prompt(steps: ReturnType<typeof buildSetupSteps>): string {
  const svc = new AssistantService({} as never, {} as never);
  const s = svc as unknown as { minimalContext(): Record<string, unknown>; systemPrompt(c: unknown, o: boolean, r?: string): string };
  const ctx = { ...s.minimalContext(), steps, nextStep: steps.find((x) => x.blocking && !x.done) ?? null, mode: "implementacion" };
  return s.systemPrompt(ctx, true, "/inicio");
}

describe("Convi monta en orden y no se despide a medias", () => {
  const conDatos = buildSetupSteps({ ...EMPTY_SETUP_FACTS, hasBusinessName: true, hasIndustry: true, hasAddress: true, hasBusinessHours: true, servicesPriced: 3 });

  it("los pendientes salen en el orden del checklist, solo los obligatorios", () => {
    const p = pasosPendientesEnOrden(conDatos);
    expect(p[0]).toMatch(/profesional/i);
    expect(p.findIndex((x) => /asistente/i.test(x))).toBeLessThan(p.findIndex((x) => /WhatsApp/i.test(x)));
    expect(p.some((x) => /Google Calendar/i.test(x))).toBe(false);
  });

  it("el prompt le muestra a Convi la lista y la regla de seguir con lo que sí se puede", () => {
    const t = prompt(conDatos);
    expect(t).toContain(`Lo que falta, en este orden: ${pasosPendientesEnOrden(conDatos).join(" → ")}`);
    expect(t).toMatch(/conectar el número va DESPUÉS de dejar el asistente publicado/);
    expect(t).toMatch(/Si el dueño posterga un paso/);
    expect(t).toMatch(/No te despidas con pasos pendientes/);
  });

  it("con todo hecho, la lista dice nada", () => {
    expect(prompt([])).toContain("Lo que falta, en este orden: nada");
  });
});
