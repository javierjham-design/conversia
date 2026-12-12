import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decideModelChange } from "../src/agents/model-change";

/* EL MODELO DE TODA LA PLATAFORMA DEL CLIENTE PASA POR EL MISMO AVISO QUE EL DE UN AGENTE.
 *
 * Con Créditos IA el modelo multiplica el consumo: la misma respuesta cuesta 1 crédito con el
 * estándar y 12 con gpt-4o. La decisión del dueño (27-oct-2026, §4 de
 * `docs/MODELO_COBRO_CREDITOS_IA.md`) es que un modelo más caro no se activa a espaldas del
 * cliente: se le muestra el impacto en SU saldo y lo acepta.
 *
 * El cambio POR AGENTE lo cumplía. El de TODA la organización —el selector «Modelo de IA del
 * cliente · aplica a TODA su plataforma», que alcanza a todos los agentes sin override— lo
 * aplicaba al instante, sin aviso, sin aceptación y sin registrar en la auditoría qué modelo se
 * puso: el payload de `platform.org.config` guardaba nombre, vigencia, kill switch y límites.
 *
 * Medido sobre el consumo real del cliente más grande (1-dic-2026): pasar de gpt-4o-mini a
 * gpt-4o multiplica su consumo ×2,2 y su cuenta mensual pasa de ~$200.000 a ~$400.000, con el
 * tope de 2 recargas dejándolo en la gracia a los pocos días. */

const RAIZ = join(__dirname, "..", "..", "..");
const CTRL = readFileSync(join(RAIZ, "apps", "api", "src", "platform", "platform.controller.ts"), "utf8");

/** Los pesos reales de la semilla, que es lo que decide si un modelo es «más caro». */
const PESOS: Record<string, number> = { "gpt-4o-mini": 1, "claude-haiku-4-5": 4, "gpt-4o": 12, "claude-opus-4-8": 50 };
const creditsOf = (m: string) => PESOS[m] ?? 50;

describe("la decisión, que es la misma de los dos caminos", () => {
  it("subir a un modelo más caro con Créditos IA PIDE aceptación", () => {
    expect(
      decideModelChange({ current: "gpt-4o-mini", requested: "gpt-4o", chargesCredits: true, creditsOf }),
    ).toBe("pedir_aceptacion");
  });

  it("bajar a uno más barato se aplica al instante: no hay nada que avisar", () => {
    expect(
      decideModelChange({ current: "gpt-4o", requested: "gpt-4o-mini", chargesCredits: true, creditsOf }),
    ).toBe("aplicar");
  });

  it("al mismo peso también: haiku→haiku o un modelo equivalente no cambia la cuenta", () => {
    expect(
      decideModelChange({ current: "claude-haiku-4-5", requested: "claude-haiku-4-5", chargesCredits: true, creditsOf }),
    ).toBe("aplicar");
  });

  it("cobrando por CONVERSACIÓN se aplica: el aviso sería falso", () => {
    // Al cliente de la unidad vieja el modelo no le cambia lo que paga. Decirle «tus créditos
    // rinden menos» sería mentirle.
    expect(
      decideModelChange({ current: "gpt-4o-mini", requested: "claude-opus-4-8", chargesCredits: false, creditsOf }),
    ).toBe("aplicar");
  });

  it("con force la decisión es FORZAR, que no es lo mismo que aplicar", () => {
    // Importa que sean dos valores distintos: «forzar» es lo que deja el rastro aparte.
    expect(
      decideModelChange({ current: "gpt-4o-mini", requested: "gpt-4o", chargesCredits: true, force: true, creditsOf }),
    ).toBe("forzar");
  });
});

describe("el camino de TODA la organización usa esa decisión", () => {
  /** El bloque del `setConfig` que decide el modelo del tenant. */
  const bloque = CTRL.match(/if \(parsed\.data\.ai !== undefined\) \{[\s\S]*?\n    \}/);

  it("existe y llama a decideModelChange, no escribe el modelo de una", () => {
    expect(bloque, "no se encontró el bloque del modelo en setConfig").toBeTruthy();
    expect(bloque![0]).toContain("decideModelChange");
  });

  it("compara contra el modelo que el tenant tiene HOY, con el estándar como piso", () => {
    // Si `current` saliera vacío, `decideModelChange` vería «no hay cambio» y aplicaría
    // cualquier cosa.
    expect(bloque![0]).toContain("defaultAgentModel()");
    expect(bloque![0]).toMatch(/current: actual/);
  });

  it("usa los pesos de la política viva, no una tabla propia", () => {
    expect(bloque![0]).toContain("readAiModelPolicy()");
    expect(bloque![0]).toMatch(/creditsOf: \(m\) => weightOfModel\(m, policy\)\.credits/);
  });

  it("pregunta si el plan cobra créditos: es lo que hace verdadero al aviso", () => {
    expect(bloque![0]).toContain("planChargesAiCredits(id)");
  });

  it("si hay que pedir aceptación, NO guarda: lanza", () => {
    const pide = bloque![0].match(/if \(accion === "pedir_aceptacion"\) \{[\s\S]*?\n      \}/);
    expect(pide, "no se encontró la rama de aceptación").toBeTruthy();
    expect(pide![0]).toContain("throw new BadRequestException");
    // Y el escrito de settings queda DESPUÉS del throw, o se guardaría igual.
    expect(bloque![0].indexOf("throw new BadRequestException")).toBeLessThan(
      bloque![0].indexOf("settings.ai = {"),
    );
  });

  it("y el mensaje dice el impacto en créditos y cómo seguir", () => {
    // El throw de la rama de ACEPTACIÓN: desde el 12-dic el bloque abre con otro (el del modelo
    // sin tarifa), así que el primero del bloque ya no es este.
    const rama = bloque![0].match(/if \(accion === "pedir_aceptacion"\) \{[\s\S]*?\n      \}/);
    const pide = rama![0].match(/throw new BadRequestException\([\s\S]*?\);/);
    expect(pide![0]).toContain("creditsPerReply");
    expect(pide![0]).toContain("conversations");
    expect(pide![0]).toContain("forceModel");
  });

  it("el override explícito existe en el esquema", () => {
    expect(CTRL).toMatch(/forceModel: z\.boolean\(\)\.optional\(\)/);
  });

  it("y cuando se fuerza, el bloque lo MARCA para que quede el rastro", () => {
    // Que el registro del forzado exista más abajo no alcanza: si nadie asigna la marca, queda
    // en null para siempre y el `if` no entra nunca. Un cambio que el cliente no aceptó pasaría
    // como un «config» cualquiera, que es de donde venía el problema.
    expect(bloque![0]).toMatch(/accion === "forzar"[\s\S]{0,80}modeloForzado = \{ from: actual, to: pedido \}/);
  });
});

describe("queda rastro de qué modelo se puso", () => {
  it("la auditoría de config incluye el modelo", () => {
    // Antes registraba nombre, vigencia, kill switch y límites — del modelo, nada.
    const audit = CTRL.match(/this\.audit\(req, "platform\.org\.config"[\s\S]*?\}\);/);
    expect(audit, "no se encontró la auditoría de config").toBeTruthy();
    expect(audit![0]).toContain("ai: parsed.data.ai");
  });

  it("y un modelo FORZADO tiene su propia acción, buscable", () => {
    expect(CTRL).toContain('"platform.org.model_forced"');
    const forzado = CTRL.match(/if \(modeloForzado\) \{[\s\S]*?\n    \}/);
    expect(forzado, "no se encontró el registro del forzado").toBeTruthy();
    expect(forzado![0]).toContain("from: modeloForzado.from");
    expect(forzado![0]).toContain("to: modeloForzado.to");
  });
});
