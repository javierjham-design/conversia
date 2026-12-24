import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parsearVeredicto, type ContextoDelJuez, type Veredicto } from "@conversia/agents";
import {
  calidadBaja,
  configDelJuez,
  correrJuez,
  detalleDeLaExcepcion,
  excepcionesDelJuicio,
  gastoDelDiaKey,
  herramientasDelPayload,
  turnoDelJuez,
  ventanaDelJuez,
  type Candidata,
  type ConfigDelJuez,
  type DepsDelJuez,
} from "./bot-quality-judge";

/**
 * VIGILANTE V2 (ADR-26) — el juez de calidad que corre cada hora en el worker.
 *
 * Las tres reglas que no se negocian, puestas a prueba: nunca toca un agente (no hay ninguna
 * dependencia que pueda hacerlo), ningún costo va a un tenant (el gasto va al contador de la
 * plataforma y para en el tope) y no abre excepciones mientras no esté calibrado (modo «registra»).
 */
const AHORA = new Date("2026-12-18T15:00:00Z");
const VENTANA = { desde: new Date("2026-12-18T14:00:00Z"), hasta: AHORA };
const v = (flags: string[]) => parsearVeredicto(JSON.stringify({ score: 0, flags, motivo: "motivo", sugerencia: "sugerencia" }))!;
const cand = (i: number, org = "org_a"): Candidata => ({ messageId: `m${i}`, organizationId: org, conversationId: `c${i}`, agentId: "ag", agentVersionId: "av", createdAt: new Date(), esVendedor: false });
const CTX: ContextoDelJuez = { negocio: "Corte $12.000", turnos: [{ rol: "cliente", texto: "¿cuánto sale?" }], herramientas: [], respuesta: "Sale $10.000" };

function deps(over: Partial<DepsDelJuez> & { veredictos?: Array<Veredicto | null>; candidatas?: Candidata[] } = {}) {
  let gasto = 0;
  const veredictos = [...(over.veredictos ?? [])];
  const guardados = new Set<string>();
  const d: DepsDelJuez = {
    muestra: vi.fn(async () => over.candidatas ?? []),
    contexto: vi.fn(async () => CTX),
    juzgar: vi.fn(async () => ({ veredicto: veredictos.length ? veredictos.shift()! : v([]), tokens: 2000, costUsd: 0.004, modelo: "claude-haiku-4-5" })),
    guardar: vi.fn(async (c: Candidata) => {
      if (guardados.has(c.messageId)) return false;
      guardados.add(c.messageId);
      return true;
    }),
    levantar: vi.fn(async () => true),
    alertar: vi.fn(async () => undefined),
    promedio24h: vi.fn(async () => ({ promedio: 90, juicios: 20 })),
    gastado: vi.fn(async () => gasto),
    sumarGasto: vi.fn(async (usd: number) => {
      gasto += usd;
    }),
    nombreDeOrg: vi.fn(async (id: string) => `Org ${id}`),
    orgDePlataforma: "org_plataforma",
    ...over,
  };
  return d;
}
const CFG: ConfigDelJuez = { encendido: true, modo: "excepciones", topeUsd: 3, modelo: "claude-haiku-4-5", heuristico: false, vendedor: null, incluyeMock: false, costoMockUsd: 0 };

describe("configuración: un valor raro nunca tumba ni abre la llave", () => {
  it("por defecto: encendido, SOLO registra, tope US$ 3, Haiku, el vendedor de TuBot", () => {
    expect(configDelJuez({ VIGILANTE_VENDEDOR: "tubot/conversia-ventas" })).toEqual({
      encendido: true, modo: "registra", topeUsd: 3, modelo: "claude-haiku-4-5", heuristico: false,
      vendedor: { org: "tubot", agente: "conversia-ventas" }, incluyeMock: false, costoMockUsd: 0,
    });
  });
  it("solo «excepciones» exacto abre excepciones; un typo se queda registrando", () => {
    expect(configDelJuez({ VIGILANTE_JUEZ_MODO: "excepciones" }).modo).toBe("excepciones");
    expect(configDelJuez({ VIGILANTE_JUEZ_MODO: "excepcion" }).modo).toBe("registra");
  });
  it("un tope ilegible cae a 3 (no a 0, que apagaría el juez; ni a infinito)", () => {
    expect(configDelJuez({ VIGILANTE_IA_TOPE_USD: "tres" }).topeUsd).toBe(3);
    expect(configDelJuez({ VIGILANTE_IA_TOPE_USD: "-1" }).topeUsd).toBe(3);
    expect(configDelJuez({ VIGILANTE_IA_TOPE_USD: "5" }).topeUsd).toBe(5);
  });
  it("con la IA en mock (simulación) usa el juez determinista", () => {
    expect(configDelJuez({ AI_PROVIDER: "mock" }).heuristico).toBe(true);
    expect(configDelJuez({ AI_PROVIDER: "anthropic" }).heuristico).toBe(false);
    expect(configDelJuez({ AI_PROVIDER: "anthropic", VIGILANTE_JUEZ_PROVEEDOR: "heuristico" }).heuristico).toBe(true);
  });
  it("«off» lo apaga", () => expect(configDelJuez({ VIGILANTE_JUEZ: "OFF" }).encendido).toBe(false));
});

describe("ventana", () => {
  it("desde la última pasada hasta ahora", () => {
    expect(ventanaDelJuez(Date.parse("2026-12-18T14:20:00Z"), AHORA).desde.toISOString()).toBe("2026-12-18T14:20:00.000Z");
  });
  it("sin pasada previa, la última hora", () => {
    expect(ventanaDelJuez(null, AHORA).desde.toISOString()).toBe("2026-12-18T14:00:00.000Z");
  });
  it("un worker caído un día no juzga un día de golpe: como mucho 2 h atrás", () => {
    expect(ventanaDelJuez(Date.parse("2026-12-17T10:00:00Z"), AHORA).desde.toISOString()).toBe("2026-12-18T13:00:00.000Z");
  });
});

describe("una pasada", () => {
  it("juzga la muestra, guarda y suma el gasto al contador de la PLATAFORMA", async () => {
    const d = deps({ candidatas: [cand(1), cand(2, "org_b")] });
    const r = await correrJuez(d, CFG, VENTANA);
    expect(r).toMatchObject({ candidatas: 2, juzgadas: 2, costoUsd: 0.008, topeAlcanzado: false, excepciones: 0 });
    expect(d.sumarGasto).toHaveBeenCalledTimes(2);
  });

  it("no hay en sus dependencias NADA que pueda tocar un agente ni cobrarle a un tenant", () => {
    const fuente = readFileSync(join(__dirname, "bot-quality-judge.ts"), "utf8");
    // Escrituras que cobrarían o tocarían un agente: ni una. (Leer el prompt sí, para darle contexto.)
    expect(fuente).not.toMatch(/recordUsage|usageEvent\.|aiRequest\.create|debitar|credit_ledger|conversationCredit|agentVersion\.(update|create|upsert|delete)|agent\.(update|create|upsert|delete)|INSERT INTO (usage_events|ai_requests|conversation_credit|agents|agent_versions)|UPDATE (agents|agent_versions)/i);
  });

  it("en el tope, para ANTES de gastar y avisa una vez por día en la org de la plataforma", async () => {
    const d = deps({ candidatas: [cand(1), cand(2), cand(3)] });
    // Cada juicio de Haiku reserva ~US$ 0,004 (2.500 tokens de entrada y 300 de salida): con 0,006
    // alcanza para uno; el segundo pasaría el tope y no se hace.
    const r = await correrJuez(d, { ...CFG, topeUsd: 0.006 }, VENTANA);
    expect(r.juzgadas).toBe(1);
    expect(r.topeAlcanzado).toBe(true);
    expect(d.juzgar).toHaveBeenCalledTimes(1);
    expect(d.levantar).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_plataforma", type: "vigilante_tope_alcanzado", severity: "warning", dedupeKey: "2026-12-18" }));
  });

  it("si la excepción del tope no puede quedar (org de plataforma mal configurada), avisa por correo/webhook", async () => {
    const d = deps({ candidatas: [cand(1)], levantar: vi.fn(async () => false) });
    const r = await correrJuez(d, { ...CFG, topeUsd: 0 }, VENTANA);
    expect(r.excepciones).toBe(0); // solo se cuentan las que de verdad quedaron
    expect(d.alertar).toHaveBeenCalledWith(expect.objectContaining({ severity: "warning", dedupeKey: "vigilante-tope:2026-12-18" }));
    expect((d.alertar as ReturnType<typeof vi.fn>).mock.calls[0][0].description).toContain("ASSISTED_SETUP_PROVIDER_ORG_ID");
  });

  it("con la excepción del tope en la cola, no manda además el correo", async () => {
    const d = deps({ candidatas: [cand(1)] });
    await correrJuez(d, { ...CFG, topeUsd: 0 }, VENTANA);
    expect(d.alertar).not.toHaveBeenCalled();
  });

  it("el tope rige también en modo «registra» (es plata, no una excepción de calidad)", async () => {
    const d = deps({ candidatas: [cand(1)] });
    const r = await correrJuez(d, { ...CFG, modo: "registra", topeUsd: 0 }, VENTANA);
    expect(r.topeAlcanzado).toBe(true);
    expect(d.juzgar).not.toHaveBeenCalled();
  });

  it("modo «registra»: guarda los juicios malos pero NO abre excepciones", async () => {
    const d = deps({ candidatas: [cand(1)], veredictos: [v(["precio_inventado", "derivacion_no_ejecutada"])], promedio24h: vi.fn(async () => ({ promedio: 10, juicios: 50 })) });
    const r = await correrJuez(d, { ...CFG, modo: "registra" }, VENTANA);
    expect(r.juzgadas).toBe(1);
    expect(d.guardar).toHaveBeenCalledTimes(1);
    expect(d.levantar).not.toHaveBeenCalled();
    expect(d.promedio24h).not.toHaveBeenCalled();
  });

  it("modo «excepciones»: una bandera crítica abre una CRÍTICA con el transcript y la sugerencia", async () => {
    const d = deps({ candidatas: [cand(1)], veredictos: [v(["precio_inventado"])] });
    await correrJuez(d, CFG, VENTANA);
    const llamada = (d.levantar as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).find((x) => x.type === "bot_falla_critica");
    expect(llamada).toMatchObject({ organizationId: "org_a", severity: "critical", dedupeKey: "precio_inventado:2026-12-18", title: "El bot de Org org_a dio un precio o una condición que no está en su información" });
    expect(llamada.detail).toContain("Cliente: ¿cuánto sale?");
    expect(llamada.detail).toContain("Bot (juzgada, nota 40/100): Sale $10.000");
    expect(llamada.detail).toContain("el vigilante no toca el agente");
  });

  it("nota bajo 50: un aviso por tenant y día", async () => {
    const d = deps({ candidatas: [cand(1)], veredictos: [v(["respuesta_vacia_o_cortada", "idioma_o_tono"])] });
    await correrJuez(d, CFG, VENTANA);
    expect(d.levantar).toHaveBeenCalledWith(expect.objectContaining({ type: "bot_respuesta_deficiente", severity: "warning", dedupeKey: "2026-12-18" }));
  });

  it("promedio de 24 h bajo 70 con 10 juicios o más: crítica de calidad baja", async () => {
    const d = deps({ candidatas: [cand(1)], promedio24h: vi.fn(async () => ({ promedio: 62.4, juicios: 12 })) });
    await correrJuez(d, CFG, VENTANA);
    expect(d.levantar).toHaveBeenCalledWith(expect.objectContaining({ type: "bot_calidad_baja", severity: "critical", title: "La calidad del bot de Org org_a está baja: 62/100 en 24 h" }));
  });

  it("un mensaje que otra réplica ya juzgó no se cuenta ni abre nada", async () => {
    const d = deps({ candidatas: [cand(1), cand(1)], veredictos: [v(["precio_inventado"]), v(["precio_inventado"])] });
    const r = await correrJuez(d, CFG, VENTANA);
    expect(r).toMatchObject({ juzgadas: 1, yaJuzgadas: 1 });
    expect((d.levantar as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0].type === "bot_falla_critica")).toHaveLength(1);
  });

  it("sin veredicto válido: no se guarda nada, pero el gasto se suma (la llamada se pagó)", async () => {
    const d = deps({ candidatas: [cand(1)], veredictos: [null] });
    const r = await correrJuez(d, CFG, VENTANA);
    expect(r).toMatchObject({ juzgadas: 0, sinVeredicto: 1, costoUsd: 0.004 });
    expect(d.guardar).not.toHaveBeenCalled();
  });
});

describe("reglas puras", () => {
  it("excepcionesDelJuicio: nada en «registra»", () => expect(excepcionesDelJuicio(v(["precio_inventado"]), "registra", "d")).toEqual([]));
  it("excepcionesDelJuicio: una por bandera crítica y la de nota baja", () => {
    expect(excepcionesDelJuicio(v(["precio_inventado", "derivacion_no_ejecutada"]), "excepciones", "2026-12-18").map((e) => `${e.type}:${e.clave}`)).toEqual([
      "bot_falla_critica:precio_inventado:2026-12-18",
      "bot_falla_critica:derivacion_no_ejecutada:2026-12-18",
      "bot_respuesta_deficiente:2026-12-18",
    ]);
    expect(excepcionesDelJuicio(v(["demasiado_larga"]), "excepciones", "d")).toEqual([]);
  });
  it("calidadBaja necesita 10 juicios (un mal rato de 3 respuestas no es «calidad baja»)", () => {
    expect(calidadBaja(40, 9)).toBe(false);
    expect(calidadBaja(69.9, 10)).toBe(true);
    expect(calidadBaja(70, 50)).toBe(false);
    expect(calidadBaja(null, 50)).toBe(false);
  });
  it("las herramientas se leen de payload.toolEvents, con su error", () => {
    expect(herramientasDelPayload({ toolEvents: [{ name: "getAvailability", output: "timeout", isError: true }, { name: "x", output: { a: 1 }, isError: false }] })).toEqual([
      { nombre: "getAvailability", ok: false, resultado: "timeout" },
      { nombre: "x", ok: true, resultado: '{"a":1}' },
    ]);
    expect(herramientasDelPayload(null)).toEqual([]);
    expect(herramientasDelPayload({ toolEvents: "raro" })).toEqual([]);
  });
  it("un turno anterior del asistente lleva sus herramientas y si lo escribió OTRO agente (la derivación de recepción al de prótesis, 23-dic)", () => {
    const recepcion = { direction: "OUTBOUND", authorType: "AGENT", agentId: "ag-recepcion", body: "Te voy a derivar con nuestro equipo de prótesis.", payload: { toolEvents: [{ name: "transferToAgent", output: '{"ok":true}', isError: false }] } };
    expect(turnoDelJuez(recepcion, "ag-protesis")).toEqual({ rol: "asistente", texto: "Te voy a derivar con nuestro equipo de prótesis.", herramientas: ["transferToAgent ok"], otroAsistente: true });
    expect(turnoDelJuez({ ...recepcion, payload: { toolEvents: [] } }, "ag-recepcion")).toEqual({ rol: "asistente", texto: "Te voy a derivar con nuestro equipo de prótesis." });
    expect(turnoDelJuez({ direction: "INBOUND", authorType: "CONTACT", body: "hola", payload: null }, "ag-recepcion")).toEqual({ rol: "cliente", texto: "hola" });
    expect(turnoDelJuez({ direction: "OUTBOUND", authorType: "USER", body: "Te ayudo yo" }, "ag-recepcion")).toEqual({ rol: "equipo", texto: "Te ayudo yo" });
  });
  it("el contador diario es UTC y compartido", () => expect(gastoDelDiaKey(AHORA)).toBe("conversia:vigilante:ia-usd:2026-12-18"));
  it("el detalle de la excepción no pasa de 2.000 caracteres", () => {
    expect(detalleDeLaExcepcion({ ...CTX, respuesta: "x".repeat(5000), turnos: Array.from({ length: 6 }, () => ({ rol: "cliente" as const, texto: "y".repeat(900) })) }, v(["precio_inventado"]), "c1").length).toBeLessThanOrEqual(2000);
  });
});

describe("el worker lo arranca", () => {
  it("cada hora, y lo apaga en el cierre", () => {
    const main = readFileSync(join(__dirname, "main.ts"), "utf8");
    expect(main).toMatch(/const stopBotQualityJudge = startBotQualityJudge\(connection\);/);
    expect(main).toMatch(/\n\s+stopBotQualityJudge\(\);/);
  });
});
