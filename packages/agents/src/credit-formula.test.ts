import { describe, expect, it } from "vitest";
import { CREDIT_POLICY_SEED, creditsForTurn, creditsForTurnConRespaldo, modeloConTarifa, parseCreditPolicy, pesoDeRespaldo, weightOfModel } from "./credit-formula";
import { MODEL_PRICING } from "./pricing";

/**
 * CRE 1 — la fórmula es lo que le cobra al cliente, así que acá se prueban los BORDES,
 * no el camino feliz: dónde empieza a cobrar un segundo bloque, qué pasa con un modelo
 * que nadie dio de alta, y qué pasa con un turno que no llamó a la IA.
 */

const CLP_PER_USD = 950; // tipo de cambio de referencia del §7

describe("§4 — fórmula: peso × máx(1, techo(tokens / 20.000))", () => {
  it("una respuesta normal cuesta 1 crédito con el modelo estándar", () => {
    const r = creditsForTurn({ model: "gpt-4o-mini", tokens: 9_600 });
    expect(r.credits).toBe(1);
    expect(r.blocks).toBe(1);
    expect(r.level).toBe("standard");
  });

  it("el bloque EXACTO sigue siendo 1 crédito; un token más ya son 2", () => {
    expect(creditsForTurn({ model: "gpt-4o-mini", tokens: 20_000 }).credits).toBe(1);
    expect(creditsForTurn({ model: "gpt-4o-mini", tokens: 20_001 }).credits).toBe(2);
  });

  it("un solo token ya cuesta el piso de una respuesta (1 bloque)", () => {
    expect(creditsForTurn({ model: "gpt-4o-mini", tokens: 1 }).credits).toBe(1);
  });

  it("CERO tokens = CERO créditos: un turno que no llamó al modelo no se cobra", () => {
    // Importa de verdad: con el proveedor caído el worker persiste el turno con
    // usage 0. Cobrar acá sería cobrarle al cliente nuestras caídas.
    for (const tokens of [0, -5, Number.NaN]) {
      const r = creditsForTurn({ model: "gpt-4o-mini", tokens });
      expect(r.credits).toBe(0);
      expect(r.blocks).toBe(0);
    }
  });

  it("el peso del modelo multiplica TODOS los bloques, no solo el primero", () => {
    // claude-haiku (peso 4) con 2 bloques de tokens = 8 créditos.
    const r = creditsForTurn({ model: "claude-haiku-4-5", tokens: 25_000 });
    expect(r.blocks).toBe(2);
    expect(r.weight).toBe(4);
    expect(r.credits).toBe(8);
  });

  it("los pesos del §4 son exactamente los que aprobó el dueño", () => {
    const esperado: Array<[string, number]> = [
      ["gpt-4o-mini", 1],
      ["claude-haiku-4-5", 4],
      ["gpt-4o", 12],
      ["claude-sonnet-4-6", 20],
      ["claude-opus-4-8", 50],
    ];
    for (const [model, credits] of esperado) {
      expect(creditsForTurn({ model, tokens: 1_000 }).credits).toBe(credits);
    }
  });

  it("una conversación tipo (3 respuestas cortas) ronda los 4,2 créditos del §5", () => {
    // El supuesto de los precios: ~4,2 créditos por conversación. Si la fórmula se
    // tocara y esto se disparara, los márgenes del catálogo dejarían de valer.
    const turnos = [9_600, 12_000, 18_000].map((t) => creditsForTurn({ model: "gpt-4o-mini", tokens: t }).credits);
    expect(turnos.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5);
  });
});

describe("§4 — modelo sin tarifa: se cobra con el peso del defaultModel y se avisa (prelanzamiento 12-dic)", () => {
  it("un modelo desconocido cobra el peso del defaultModel (1), NO premium, y queda marcado para alertar", () => {
    const r = creditsForTurn({ model: "modelo-que-nadie-dio-de-alta", tokens: 1_000 });
    expect(r.credits).toBe(1);
    expect(r.level).toBe("standard");
    expect(r.modelKnown).toBe(false);
    // El campo histórico sigue en la política, pero ya no decide el cobro.
    expect(r.credits).not.toBe(CREDIT_POLICY_SEED.unknownModel.credits);
  });

  it("el respaldo sigue al defaultModel de la política vigente, no a la semilla", () => {
    const p = parseCreditPolicy({ defaultModel: "claude-haiku-4-5" });
    expect(creditsForTurn({ model: "gpt-4o-mini-typo", tokens: 1_000, policy: p }).credits).toBe(4);
  });

  it("un defaultModel que tampoco tiene tarifa cae al estándar de la semilla, nunca a premium", () => {
    const p = parseCreditPolicy({ defaultModel: "otro-typo" });
    expect(pesoDeRespaldo(p)).toEqual({ level: "standard", credits: 1 });
    expect(creditsForTurn({ model: "gpt-4o-mini-typo", tokens: 1_000, policy: p }).credits).toBe(1);
  });

  it("los nombres heredados de Object no cuentan como modelo (antes cobraban NaN)", () => {
    for (const model of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(modeloConTarifa(model)).toBe(false);
      const r = creditsForTurn({ model, tokens: 1_000 });
      expect(r.credits).toBe(1);
      expect(r.modelKnown).toBe(false);
    }
  });

  it("modeloConTarifa: los de la política sí, el resto no", () => {
    expect(modeloConTarifa("gpt-4o-mini")).toBe(true);
    expect(modeloConTarifa(" gpt-4o-mini ")).toBe(true);
    expect(modeloConTarifa("gpt-4o-mini-typo")).toBe(false);
    expect(modeloConTarifa("")).toBe(false);
    expect(modeloConTarifa(null)).toBe(false);
    expect(modeloConTarifa("modelo-nuevo", parseCreditPolicy({ models: { "modelo-nuevo": { level: "plus", credits: 3 } } }))).toBe(true);
  });

  it("un modelo conocido NO levanta alerta", () => {
    expect(creditsForTurn({ model: "gpt-4o-mini", tokens: 1_000 }).modelKnown).toBe(true);
  });

  it("nombre vacío o basura no rompe el cobro", () => {
    for (const model of ["", "   "]) {
      expect(weightOfModel(model).known).toBe(false);
    }
  });
});

describe("§4 — todo modelo que la plataforma sabe facturar tiene peso", () => {
  it("ningún modelo de MODEL_PRICING queda sin nivel", () => {
    // El agujero real: alguien agrega un modelo a pricing.ts (para medir su costo),
    // un agente lo usa, y acá cae en "desconocido". Se cobraría premium y el cliente
    // reclamaría. Si este test se cae, hay que ponerle peso al modelo nuevo.
    const sinPeso = Object.keys(MODEL_PRICING).filter((m) => !weightOfModel(m).known);
    expect(sinPeso).toEqual([]);
  });

  it("ningún modelo cuesta más de $2,5 CLP por crédito a la mezcla de tokens mediana", () => {
    // Meta del §5: ~$2,1 por crédito. El tope de $2,5 es ese objetivo más el margen
    // entre la mezcla mediana del §7 (9.600 entrada / 60 salida) y el costo medio
    // medido. Un peso mal puesto (p. ej. sonnet en 4) rompe acá, no en producción.
    const TOPE_CLP_POR_CREDITO = 2.5;
    const caros: string[] = [];
    for (const [model, w] of Object.entries(CREDIT_POLICY_SEED.models)) {
      const p = MODEL_PRICING[model];
      if (!p) continue; // modelo con peso pero sin precio: no es este test
      const costoUsd = (9_600 * p.inputPerMTok + 60 * p.outputPerMTok) / 1_000_000;
      const clpPorCredito = (costoUsd * CLP_PER_USD) / w.credits;
      if (clpPorCredito > TOPE_CLP_POR_CREDITO) caros.push(`${model}: $${clpPorCredito.toFixed(2)}`);
    }
    expect(caros).toEqual([]);
  });
});

describe("política leída de platform_settings", () => {
  it("una fila vacía deja la semilla calibrada (no deja el cobro en 0)", () => {
    const p = parseCreditPolicy({});
    expect(p.tokensPerCredit).toBe(20_000);
    expect(p.graceCredits).toBe(100);
    expect(p.models["gpt-4o-mini"].credits).toBe(1);
  });

  it("el dueño puede cambiar el bloque y la gracia sin tocar código", () => {
    const p = parseCreditPolicy({ tokensPerCredit: 10_000, graceCredits: 40 });
    expect(creditsForTurn({ model: "gpt-4o-mini", tokens: 15_000, policy: p }).credits).toBe(2);
    expect(p.graceCredits).toBe(40);
  });

  it("puede agregar un modelo nuevo con su peso, sin desplegar", () => {
    const p = parseCreditPolicy({ models: { "modelo-nuevo": { level: "plus", credits: 3 } } });
    const r = creditsForTurn({ model: "modelo-nuevo", tokens: 1_000, policy: p });
    expect(r.credits).toBe(3);
    expect(r.modelKnown).toBe(true);
    // Y no se pierden los sembrados.
    expect(creditsForTurn({ model: "gpt-4o", tokens: 1_000, policy: p }).credits).toBe(12);
  });

  it("valores corruptos (0, negativos, texto, null) caen a la semilla", () => {
    const p = parseCreditPolicy({
      tokensPerCredit: 0,
      graceCredits: -3,
      unknownModel: { level: "inventado", credits: "muchos" },
      models: { "gpt-4o-mini": { credits: 0 } },
    });
    expect(p.tokensPerCredit).toBe(20_000);
    expect(p.graceCredits).toBe(100);
    expect(p.unknownModel).toEqual({ level: "premium", credits: 50 });
    expect(p.models["gpt-4o-mini"].credits).toBe(1); // no se regala el servicio
  });

  it("un JSON que no es objeto no rompe nada", () => {
    for (const raw of [null, undefined, 42, "texto", []]) {
      expect(parseCreditPolicy(raw).tokensPerCredit).toBe(20_000);
    }
  });
});

/**
 * EL RESPALDO DEL MODELO NO LO PAGA EL CLIENTE.
 *
 * Entre el 24 y el 29 de octubre estuvimos cinco días con la clave de OpenAI revocada y los
 * bots respondiendo con Haiku. Cobrando por el modelo que respondió, a cada cliente con
 * gpt-4o-mini configurado se le cobraba CUATRO veces más por una caída nuestra: pidió peso 1
 * y recibió peso 4 sin enterarse.
 */
describe("§6 — el peso menor entre el configurado y el que respondió", () => {
  it("configurado mini y respondió Haiku por respaldo → 1 crédito por bloque", () => {
    const r = creditsForTurnConRespaldo({ configuredModel: "gpt-4o-mini", respondedModel: "claude-haiku-4-5", tokens: 1_000 });
    expect(r.credits).toBe(1);
    expect(r.weight).toBe(1);
    expect(r.level).toBe("standard");
    expect(r.respaldo).toBe(true);
  });

  it("configurado Haiku y respondió Haiku → 4 (no hay respaldo que absorber)", () => {
    const r = creditsForTurnConRespaldo({ configuredModel: "claude-haiku-4-5", respondedModel: "claude-haiku-4-5", tokens: 1_000 });
    expect(r.credits).toBe(4);
    expect(r.respaldo).toBe(false);
  });

  it("el ajuste multiplica por los BLOQUES, no cobra un crédito y listo", () => {
    // Una respuesta larga sigue costando lo que ocupa: lo que baja es el peso, no el largo.
    const r = creditsForTurnConRespaldo({ configuredModel: "gpt-4o-mini", respondedModel: "claude-sonnet-4-6", tokens: 45_000 });
    expect(r.blocks).toBe(3);
    expect(r.credits).toBe(3);
  });

  it("si respondió uno MÁS BARATO que el configurado, se cobra el barato", () => {
    // El cliente no paga por un modelo que no recibió.
    const r = creditsForTurnConRespaldo({ configuredModel: "claude-sonnet-4-6", respondedModel: "gpt-4o-mini", tokens: 1_000 });
    expect(r.credits).toBe(1);
    expect(r.respaldo).toBe(false);
  });

  /**
   * MODELO SIN TARIFA (prelanzamiento, 12-dic-2026). Antes: premium, 50 créditos por bloque —
   * el plan mensual (400) se iba en 8 respuestas por un nombre mal escrito en el Super Admin.
   */
  it.each([
    // [configurado, respondió, créditos esperados, modelKnown, configuredKnown]
    ["gpt-4o-mini", "modelo-raro-v9", 1, false, true], // desconocido + configurado conocido → el del configurado
    ["claude-haiku-4-5", "modelo-raro-v9", 4, false, true], // ídem, con otro peso
    ["gpt-4o-mini-typo", "gpt-4o-mini-typo", 1, false, false], // los dos sin tarifa → el del defaultModel
    [null, "gpt-4o-mini-typo", 1, false, null], // turno viejo sin configurado → el del defaultModel
    ["gpt-4o-mini-typo", "claude-haiku-4-5", 1, true, false], // configurado sin tarifa vale como defaultModel para el menor
    ["gpt-4o-mini", "gpt-4o-mini", 1, true, true], // conocido: igual que siempre
    ["gpt-4o", "gpt-4o", 12, true, true], // conocido caro: igual que siempre
  ] as const)("configurado %s y respondió %s → %i crédito(s)", (configuredModel, respondedModel, creditos, modelKnown, configuredKnown) => {
    const r = creditsForTurnConRespaldo({ configuredModel, respondedModel, tokens: 1_000 });
    expect(r.credits).toBe(creditos);
    expect(r.modelKnown).toBe(modelKnown);
    expect(r.configuredKnown).toBe(configuredKnown);
  });

  it("modelo DESCONOCIDO con respuesta larga: el peso de respaldo también multiplica los bloques", () => {
    const r = creditsForTurnConRespaldo({ configuredModel: "gpt-4o-mini-typo", respondedModel: "gpt-4o-mini-typo", tokens: 45_000 });
    expect(r.blocks).toBe(3);
    expect(r.credits).toBe(3);
  });

  it("ningún turno con un modelo sin tarifa cuesta más que el configurado o el defaultModel", () => {
    // La invariante de la prueba de carga e1: nunca −50 por turno.
    for (const configuredModel of [null, "gpt-4o-mini", "gpt-4o-mini-typo", "x"]) {
      for (const respondedModel of ["gpt-4o-mini-typo", "claude-opus-9", "", "constructor"]) {
        expect(creditsForTurnConRespaldo({ configuredModel, respondedModel, tokens: 9_660 }).credits).toBeLessThanOrEqual(1);
      }
    }
  });

  it("sin modelo configurado (turno viejo, recuperado) se cobra el que respondió", () => {
    for (const configuredModel of [null, undefined, "", "   "]) {
      const r = creditsForTurnConRespaldo({ configuredModel, respondedModel: "claude-haiku-4-5", tokens: 1_000 });
      expect(r.credits).toBe(4);
      expect(r.respaldo).toBe(false);
    }
  });

  it("cero tokens sigue siendo cero créditos (no hubo respuesta que cobrar)", () => {
    const r = creditsForTurnConRespaldo({ configuredModel: "gpt-4o-mini", respondedModel: "claude-opus-4-8", tokens: 0 });
    expect(r.credits).toBe(0);
    expect(r.respaldo).toBe(false);
  });

  it("respeta la política vigente, no la semilla", () => {
    const p = parseCreditPolicy({ models: { "gpt-4o-mini": { level: "standard", credits: 2 } } });
    const r = creditsForTurnConRespaldo({ configuredModel: "gpt-4o-mini", respondedModel: "claude-haiku-4-5", tokens: 1_000, policy: p });
    expect(r.credits).toBe(2);
  });
});
