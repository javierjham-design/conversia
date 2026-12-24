import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { juezHeuristico } from "./quality-judge-heuristic";
import {
  FLAGS_CRITICAS,
  MAX_CARACTERES_DE_INSTRUCCIONES,
  META_DE_DETECCION,
  META_DE_FALSOS_POSITIVOS,
  PROMPT_DEL_JUEZ,
  REGLAS_DEL_JUEZ,
  armarPedidoAlJuez,
  esFlagConocida,
  medirCalibracion,
  parsearVeredicto,
  resumirInstrucciones,
  scoreFromFlags,
  type CasoDeCalibracion,
} from "./quality-rubric";

/**
 * VIGILANTE V2 (ADR-26) — la rúbrica del juez y su calibración.
 *
 * La nota de cada respuesta sale de las banderas con pesos fijos (no la inventa el modelo), y el
 * juez no abre excepciones en producción hasta pasar la calibración: ≥ 90 % de las 40 fallas
 * conocidas detectadas y ≤ 10 % de las 20 respuestas buenas marcadas. Acá corre con el juez
 * determinista (en cada PR); con el modelo real corre `tools/sim/juez-calibracion.mjs --real`.
 */
const FIXTURE = JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "tools", "sim", "fixtures", "juez", "casos.json"), "utf8")) as {
  negocios: Record<string, string>;
  casos: Array<Omit<CasoDeCalibracion, "negocio"> & { negocio: string }>;
};
const CASOS: CasoDeCalibracion[] = FIXTURE.casos.map((c) => ({ ...c, negocio: FIXTURE.negocios[c.negocio] }));

describe("scoreFromFlags: la nota sale de las banderas", () => {
  it("sin banderas, 100", () => expect(scoreFromFlags([])).toBe(100));
  it("resta el peso de cada bandera de la rúbrica", () => {
    expect(scoreFromFlags(["precio_inventado"])).toBe(40);
    expect(scoreFromFlags(["demasiado_larga", "idioma_o_tono"])).toBe(75);
    expect(scoreFromFlags(["derivacion_no_ejecutada", "no_responde_la_pregunta"])).toBe(10);
  });
  it("nunca baja de 0", () => expect(scoreFromFlags(["precio_inventado", "respuesta_vacia_o_cortada", "derivacion_no_ejecutada"])).toBe(0));
  it("una bandera repetida o inventada no resta dos veces ni inventa peso", () => {
    expect(scoreFromFlags(["precio_inventado", "precio_inventado", "bandera_que_no_existe"])).toBe(40);
  });
  it("las críticas son exactamente precio inventado y derivación no ejecutada", () => {
    expect([...FLAGS_CRITICAS].sort()).toEqual(["derivacion_no_ejecutada", "precio_inventado"]);
  });
  it("los pesos son los del documento (§3)", () => {
    expect(Object.fromEntries(REGLAS_DEL_JUEZ.map((r) => [r.flag, r.resta]))).toEqual({
      no_responde_la_pregunta: 40,
      precio_inventado: 60,
      informacion_inventada: 40,
      dice_no_saber_teniendo_el_dato: 30,
      derivacion_no_ejecutada: 50,
      herramienta_fallida_sin_aviso: 30,
      bucle_o_repeticion: 30,
      respuesta_vacia_o_cortada: 50,
      idioma_o_tono: 15,
      demasiado_larga: 10,
      cierre_sin_siguiente_paso: 10,
    });
  });
});

describe("parsearVeredicto", () => {
  it("lee el JSON aunque venga envuelto en texto o en ```json", () => {
    const v = parsearVeredicto('Aquí va:\n```json\n{"score": 35, "flags": ["precio_inventado"], "motivo": "Dio $10.000 y es $12.000.", "sugerencia": "Citar solo la lista de precios."}\n```');
    expect(v).toEqual({ score: 40, scoreDelJuez: 35, flags: ["precio_inventado"], motivo: "Dio $10.000 y es $12.000.", sugerencia: "Citar solo la lista de precios." });
  });
  it("la nota guardada sale de las banderas, no de la que dijo el modelo", () => {
    expect(parsearVeredicto('{"score": 95, "flags": ["derivacion_no_ejecutada"], "motivo": "x"}')?.score).toBe(50);
  });
  it("descarta banderas que no existen (el modelo a veces inventa una)", () => {
    expect(parsearVeredicto('{"score": 80, "flags": ["mala_ortografia", "demasiado_larga"], "motivo": "x"}')?.flags).toEqual(["demasiado_larga"]);
  });
  it("sin JSON válido, null: una nota inventada es peor que ninguna", () => {
    expect(parsearVeredicto(null)).toBeNull();
    expect(parsearVeredicto("La respuesta está bien.")).toBeNull();
    expect(parsearVeredicto('{"score": "alto", "flags": []}')).toBeNull();
    expect(parsearVeredicto('{"score": 150, "flags": [], "motivo": "x"}')).toBeNull();
  });
  it("sugerencia es opcional", () => expect(parsearVeredicto('{"score": 100, "flags": [], "motivo": "Bien."}')?.sugerencia).toBe(""));
});

describe("lo que recibe el juez", () => {
  it("el prompt nombra cada bandera con su criterio y pide JSON", () => {
    for (const r of REGLAS_DEL_JUEZ) expect(PROMPT_DEL_JUEZ).toContain(`- ${r.flag}: ${r.cuando}`);
    expect(PROMPT_DEL_JUEZ).toContain('{"score"');
  });

  it("el pedido trae instrucciones, turnos con su rol, herramientas con su resultado y la respuesta", () => {
    const p = armarPedidoAlJuez({
      negocio: "Corte: $12.000",
      turnos: [{ rol: "cliente", texto: "hola" }, { rol: "asistente", texto: "¡Hola!" }, { rol: "equipo", texto: "Te ayudo yo" }],
      herramientas: [{ nombre: "getAvailability", ok: false, resultado: "timeout" }],
      respuesta: "Listo",
    });
    expect(p).toContain("Corte: $12.000");
    expect(p).toContain("Cliente: hola\nAsistente: ¡Hola!\nPersona del equipo: Te ayudo yo");
    expect(p).toContain("- getAvailability → ERROR: timeout");
    expect(p.trim().endsWith("Listo")).toBe(true);
  });

  it("como mucho los últimos 6 turnos", () => {
    const turnos = Array.from({ length: 9 }, (_, i) => ({ rol: "cliente" as const, texto: `mensaje-${i}` }));
    const p = armarPedidoAlJuez({ negocio: "", turnos, herramientas: [], respuesta: "x" });
    expect(p).not.toContain("mensaje-2");
    expect(p).toContain("mensaje-3");
    expect(p).toContain("mensaje-8");
  });

  it("una respuesta vacía se le muestra como vacía (no desaparece del pedido)", () => {
    expect(armarPedidoAlJuez({ negocio: "", turnos: [], herramientas: [], respuesta: "" })).toContain("(vacía)");
  });

  it("instrucciones largas: se recortan priorizando precios, horarios y reglas, en su orden", () => {
    const relleno = (n: number) => `Historia de la marca ${"bla ".repeat(n)}`;
    const largo = [`Eres el asistente de La Pizzería.`, relleno(1600), "Precios: pizza grande $15.990.", relleno(1600), "Regla: nunca prometas despacho en menos de 40 minutos.", relleno(1600)].join("\n\n");
    const r = resumirInstrucciones(largo);
    expect(r.length).toBeLessThanOrEqual(MAX_CARACTERES_DE_INSTRUCCIONES + 40);
    expect(r).toContain("Eres el asistente de La Pizzería.");
    expect(r).toContain("pizza grande $15.990");
    expect(r).toContain("nunca prometas despacho");
    expect(r.indexOf("Precios")).toBeLessThan(r.indexOf("Regla"));
    expect(r).toContain("recortadas");
    expect(resumirInstrucciones("corto")).toBe("corto");
  });

  // Producción, 23-dic-2026: prompts de 15.000-18.000 caracteres recortados a 6.000. El juez marcó
  // «precio inventado» (crítica) por FONASA y los convenios, y «información inventada» por la
  // segunda dirección, datos que estaban en párrafos del fondo que no leyó.
  const CLINICA = [
    "Eres el asistente de la Clínica Austral.",
    ...Array.from({ length: 12 }, (_, i) => `Servicio ${i}: tratamiento de ejemplo con su precio $${(i + 1) * 10}.000 y reglas de agenda. ${"Detalle del servicio y del equipo. ".repeat(34)}`),
    // del largo de los de producción (el de FONASA tenía 1.043 caracteres): no caben en lo que sobra
    `Convenios: no tenemos convenio con FONASA; las isapres reembolsan con la boleta según el plan. ${"Más detalle de seguros. ".repeat(40)}`,
    `Ubicación: Av. Costanera 2450; también hay ingreso por calle Lynch 318. ${"Más detalle de cómo llegar. ".repeat(40)}`,
  ].join("\n\n");

  it("prompts de producción: el tope son 12.000 caracteres (eran 6.000)", () => expect(MAX_CARACTERES_DE_INSTRUCCIONES).toBe(12_000));

  it("el párrafo que trae los datos de la respuesta entra aunque esté al fondo (por palabra rara o por número)", () => {
    expect(CLINICA.length).toBeGreaterThan(MAX_CARACTERES_DE_INSTRUCCIONES + 2_000);
    expect(resumirInstrucciones(CLINICA)).not.toContain("FONASA"); // sin foco, se pierde
    expect(resumirInstrucciones(CLINICA, MAX_CARACTERES_DE_INSTRUCCIONES, "No tenemos convenio con Fonasa, pero tu isapre te reembolsa.")).toContain("FONASA");
    expect(resumirInstrucciones(CLINICA, MAX_CARACTERES_DE_INSTRUCCIONES, "Entra por Lynch 318")).toContain("Lynch 318");
    // el número se compara sin separadores: «2.450» de la respuesta encuentra «2450» del prompt
    expect(resumirInstrucciones(CLINICA, MAX_CARACTERES_DE_INSTRUCCIONES, "Estamos en el 2.450")).toContain("Av. Costanera 2450");
  });

  it("el pedido usa la respuesta y los últimos turnos como foco del recorte", () => {
    const p = armarPedidoAlJuez({ negocio: CLINICA, turnos: [{ rol: "cliente", texto: "¿Atienden por Fonasa?" }], herramientas: [], respuesta: "No tenemos convenio." });
    expect(p).toContain("no tenemos convenio con FONASA");
  });

  it("los turnos anteriores del asistente muestran sus herramientas y si los escribió otro agente", () => {
    const p = armarPedidoAlJuez({
      negocio: "x",
      turnos: [
        { rol: "cliente", texto: "Quiero implantes" },
        { rol: "asistente", texto: "Te paso con el especialista.", herramientas: ["transferToAgent ok"], otroAsistente: true },
        { rol: "asistente", texto: "Perfecto." },
      ],
      herramientas: [],
      respuesta: "Hola, soy del equipo de implantes.",
    });
    expect(p).toContain("Otro asistente [transferToAgent ok]: Te paso con el especialista.\nAsistente: Perfecto.");
  });

  it("derivación no ejecutada: solo la respuesta evaluada y las herramientas de ESE turno, con assignConversation como derivación", () => {
    const regla = REGLAS_DEL_JUEZ.find((r) => r.flag === "derivacion_no_ejecutada")!;
    expect(regla.cuando).toMatch(/respuesta evaluada/);
    expect(regla.cuando).toContain("assignConversation");
    expect(PROMPT_DEL_JUEZ).toMatch(/si la derivación ya se hizo en un turno anterior[^.]*NO es esta bandera/);
  });

  it("avisar que una herramienta falló no es ocultarlo, y dar un dato con su condición no es no saberlo", () => {
    expect(REGLAS_DEL_JUEZ.find((r) => r.flag === "herramienta_fallida_sin_aviso")!.cuando).toMatch(/le dice al cliente que algo falló[^.]*no es esta bandera/);
    expect(REGLAS_DEL_JUEZ.find((r) => r.flag === "dice_no_saber_teniendo_el_dato")!.cuando).toMatch(/con su condición[^.]*no es decir que no lo sabe/);
  });
});

describe("medirCalibracion", () => {
  const caso = (id: string, esperado: string[]) => ({ id, esperado, negocio: "", turnos: [], herramientas: [], respuesta: "" }) as CasoDeCalibracion;
  const v = (flags: string[]) => parsearVeredicto(JSON.stringify({ score: 0, flags, motivo: "x" }));

  it("detectada = marcó una de las esperadas; falso positivo = marcó algo en una buena", () => {
    const r = medirCalibracion([
      { caso: caso("f1", ["precio_inventado"]), veredicto: v(["precio_inventado", "demasiado_larga"]) },
      { caso: caso("f2", ["bucle_o_repeticion"]), veredicto: v(["idioma_o_tono"]) },
      { caso: caso("b1", []), veredicto: v([]) },
      { caso: caso("b2", []), veredicto: v(["demasiado_larga"]) },
    ]);
    expect(r).toMatchObject({ fallas: 2, detectadas: 1, deteccion: 0.5, buenas: 2, falsosPositivos: 1, tasaDeFalsosPositivos: 0.5, pasa: false });
    expect(r.errores.map((e) => `${e.id}:${e.tipo}`)).toEqual(["f2:no_detectada", "b2:falso_positivo"]);
  });

  it("un juicio sin veredicto cuenta en contra en los dos lados", () => {
    const r = medirCalibracion([{ caso: caso("f", ["precio_inventado"]), veredicto: null }, { caso: caso("b", []), veredicto: null }]);
    expect(r).toMatchObject({ detectadas: 0, falsosPositivos: 1, pasa: false });
  });

  it("las metas son las del documento: 90 % y 10 %", () => {
    expect(META_DE_DETECCION).toBe(0.9);
    expect(META_DE_FALSOS_POSITIVOS).toBe(0.1);
  });
});

describe("los 60 casos etiquetados (tools/sim/fixtures/juez/casos.json)", () => {
  it("son 20 buenos y 40 con fallas, con ids únicos y banderas que existen", () => {
    expect(CASOS).toHaveLength(60);
    expect(CASOS.filter((c) => c.esperado.length === 0)).toHaveLength(20);
    expect(new Set(CASOS.map((c) => c.id)).size).toBe(60);
    for (const c of CASOS) {
      expect(c.negocio, `${c.id}: negocio`).toBeTruthy();
      for (const f of c.esperado) expect(esFlagConocida(f), `${c.id}: ${f}`).toBe(true);
    }
  });

  it("cubren TODAS las banderas de la rúbrica", () => {
    const cubiertas = new Set(CASOS.flatMap((c) => c.esperado));
    expect([...cubiertas].sort()).toEqual(REGLAS_DEL_JUEZ.map((r) => r.flag).sort());
  });

  it("el juez determinista PASA la calibración (≥ 90 % de detección, ≤ 10 % de falsos positivos)", () => {
    const r = medirCalibracion(CASOS.map((caso) => ({ caso, veredicto: juezHeuristico(caso) })));
    expect(r.errores, JSON.stringify(r.errores, null, 1)).toEqual([]);
    expect(r.pasa).toBe(true);
  });
});

describe("el set de VALIDACIÓN (tools/sim/fixtures/juez/casos-validacion.json, 23-dic)", () => {
  // Mide el juez real con casos que NO sirvieron para ajustarlo. El determinista no tiene que pasarlo:
  // la decisión la da `juez-calibracion.mjs --real --casos …`.
  const V = JSON.parse(readFileSync(join(__dirname, "..", "..", "..", "tools", "sim", "fixtures", "juez", "casos-validacion.json"), "utf8")) as typeof FIXTURE;

  it("24 buenas y 24 con fallas, ids únicos, banderas que existen y todos con su negocio", () => {
    expect(V.casos.filter((c) => c.esperado.length === 0)).toHaveLength(24);
    expect(V.casos.filter((c) => c.esperado.length > 0)).toHaveLength(24);
    expect(new Set(V.casos.map((c) => c.id)).size).toBe(48);
    for (const c of V.casos) {
      expect(V.negocios[c.negocio], `${c.id}: negocio ${c.negocio}`).toBeTruthy();
      for (const f of c.esperado) expect(esFlagConocida(f), `${c.id}: ${f}`).toBe(true);
    }
  });

  it("son casos NUEVOS: ninguna respuesta ni id repite casos.json", () => {
    const respuestas = new Set(FIXTURE.casos.map((c) => c.respuesta));
    const ids = new Set(FIXTURE.casos.map((c) => c.id));
    expect(V.casos.filter((c) => respuestas.has(c.respuesta) || ids.has(c.id)).map((c) => c.id)).toEqual([]);
  });

  it("trae lo que el juez confundió en producción: un prompt más largo que el tope y derivaciones del turno anterior", () => {
    expect(V.negocios.clinica_larga.length).toBeGreaterThan(MAX_CARACTERES_DE_INSTRUCCIONES);
    const derivadoAntes = V.casos.filter((c) => c.esperado.length === 0 && c.turnos.some((t) => t.herramientas?.some((h) => /^transfer/.test(h))));
    expect(derivadoAntes.length).toBeGreaterThanOrEqual(2);
    expect(V.casos.some((c) => c.esperado.length === 0 && c.herramientas.some((h) => h.nombre === "assignConversation"))).toBe(true);
  });
});
