import { describe, expect, it } from "vitest";
import {
  ENFRIAMIENTO_HORAS,
  esHorarioDeSilencio,
  evaluarReglas,
  filtrarCandidatas,
  haceCuanto,
  hitoDeLecturaPendiente,
  horaDelTenant,
  instruccionesConAjuste,
  leerConversacionesSinIa,
  propuestaVencida,
  recibePropuestasDeConvi,
  redactarPropuesta,
  semanaIsoDelTenant,
  sugerenciaDeLaSemana,
  type Candidata,
  type HechosDelTenant,
  type PropuestaPrevia,
} from "./convi-proactivo";

/**
 * L1 — Convi toma la iniciativa. Relojes FIJOS: diciembre en Chile es horario de verano (UTC-3) y Bogotá
 * es UTC-5 todo el año, así que «las 22:00 del tenant» cae a horas distintas del servidor.
 */
const H = 3_600_000;
// Lunes 21-dic-2026, 12:00 en Santiago (15:00 UTC).
const LUNES_MEDIODIA = new Date("2026-12-21T15:00:00Z");
const hace = (horas: number, desde = LUNES_MEDIODIA) => new Date(desde.getTime() - horas * H);

const hechos = (p: Partial<HechosDelTenant> = {}): HechosDelTenant => ({
  zonaHoraria: "America/Santiago",
  asistenteCreadoEn: null,
  canalConectadoEn: null,
  publicadoEn: null,
  conversacionesReales: 0,
  respuestasMarcadas: [],
  sinResponder: [],
  saldoBajo: null,
  topeIa: null,
  ...p,
});
const tipos = (cs: Candidata[]) => cs.map((c) => c.kind);
const previa = (p: Partial<PropuestaPrevia> & Pick<PropuestaPrevia, "kind">): PropuestaPrevia => ({ dedupeKey: `${p.kind}:x`, status: "open", createdAt: hace(1), ...p });

describe("hora del tenant y silencio nocturno", () => {
  it("lee la hora en la zona del tenant, no la del servidor", () => {
    expect(horaDelTenant(LUNES_MEDIODIA, "America/Santiago")).toMatchObject({ hora: 12, diaSemana: 1, fecha: "2026-12-21" });
    expect(horaDelTenant(LUNES_MEDIODIA, "America/Bogota")).toMatchObject({ hora: 10, diaSemana: 1 });
  });
  it("una zona inválida cae a la hora de Chile en vez de tumbar la pasada", () => {
    expect(horaDelTenant(LUNES_MEDIODIA, "Marte/Olimpo").hora).toBe(12);
  });
  it("silencio de 22:00 a 08:00 hora del tenant", () => {
    const a = (iso: string, zona = "America/Santiago") => esHorarioDeSilencio(new Date(iso), zona);
    expect(a("2026-12-22T00:59:00Z")).toBe(false); // 21:59 en Santiago → todavía no
    expect(a("2026-12-22T01:00:00Z")).toBe(true); // 22:00
    expect(a("2026-12-22T10:59:00Z")).toBe(true); // 07:59
    expect(a("2026-12-22T11:00:00Z")).toBe(false); // 08:00
    // A las 01:00 UTC en Santiago son las 22:00 (silencio) y en Bogotá las 20:00 (no).
    expect(a("2026-12-22T01:00:00Z", "America/Bogota")).toBe(false);
  });
  it("21:59 no es silencio", () => {
    expect(esHorarioDeSilencio(new Date("2026-12-22T00:59:00Z"), "America/Bogota")).toBe(false);
    expect(esHorarioDeSilencio(new Date("2026-12-21T00:59:00Z"), "America/Santiago")).toBe(false);
  });
  it("de noche no sale NADA, aunque haya un cliente esperando", () => {
    const noche = new Date("2026-12-22T03:00:00Z"); // 00:00 en Santiago
    const c = evaluarReglas(hechos({ sinResponder: [{ conversationId: "c1", contacto: "Ana", desde: hace(1, noche) }] }), noche);
    expect(c).toHaveLength(1);
    expect(filtrarCandidatas(c, [], noche, "America/Santiago")).toEqual([]);
  });
});

describe("a quién le propone", () => {
  it("nunca a la org de la plataforma Conversia (slug «conversia»); a los tenants sí", () => {
    expect(recibePropuestasDeConvi({ slug: "conversia" })).toBe(false);
    expect(recibePropuestasDeConvi({ slug: " Conversia " })).toBe(false);
    expect(recibePropuestasDeConvi({ slug: "qa-prueba-real-1792332073" })).toBe(true);
    expect(recibePropuestasDeConvi({ slug: "conversia-demo" })).toBe(true);
    expect(recibePropuestasDeConvi({ slug: null })).toBe(true);
  });
});

describe("las reglas", () => {
  it("montaje_incompleto: a las 2 h de crear el asistente sin canal (no antes)", () => {
    expect(tipos(evaluarReglas(hechos({ asistenteCreadoEn: hace(1.99) }), LUNES_MEDIODIA))).toEqual([]);
    const c = evaluarReglas(hechos({ asistenteCreadoEn: hace(2) }), LUNES_MEDIODIA);
    expect(c).toMatchObject([{ kind: "montaje_incompleto", datos: { paso: "conectar_canal" } }]);
  });
  it("montaje_incompleto: canal conectado y a las 24 h sin publicar", () => {
    expect(evaluarReglas(hechos({ asistenteCreadoEn: hace(48), canalConectadoEn: hace(23) }), LUNES_MEDIODIA)).toEqual([]);
    expect(evaluarReglas(hechos({ asistenteCreadoEn: hace(48), canalConectadoEn: hace(24) }), LUNES_MEDIODIA)).toMatchObject([{ kind: "montaje_incompleto", datos: { paso: "publicar" } }]);
  });
  it("sin_prueba_real: publicado, canal de hace 24 h y ninguna conversación real", () => {
    const base = { asistenteCreadoEn: hace(72), canalConectadoEn: hace(24), publicadoEn: hace(30) };
    expect(tipos(evaluarReglas(hechos(base), new Date("2026-12-20T15:00:00Z")))).toEqual([]); // el canal todavía no cumple 24 h
    expect(tipos(evaluarReglas(hechos(base), LUNES_MEDIODIA))).toContain("sin_prueba_real");
    expect(tipos(evaluarReglas(hechos({ ...base, conversacionesReales: 1 }), LUNES_MEDIODIA))).not.toContain("sin_prueba_real");
  });
  it("primeras_conversaciones: hitos 3, 10 y 30; si salta de 2 a 12 lee una vez (la de 10)", () => {
    expect(hitoDeLecturaPendiente(2, [])).toBeNull();
    expect(hitoDeLecturaPendiente(3, [])).toBe(3);
    expect(hitoDeLecturaPendiente(12, [])).toBe(10);
    expect(hitoDeLecturaPendiente(12, [10])).toBeNull();
    expect(hitoDeLecturaPendiente(29, [3, 10])).toBeNull();
    expect(hitoDeLecturaPendiente(30, [10])).toBe(30);
    expect(evaluarReglas(hechos({ conversacionesReales: 3 }), LUNES_MEDIODIA)).toMatchObject([{ kind: "primeras_conversaciones", dedupeKey: "primeras_conversaciones:3" }]);
  });
  it("respuesta_deficiente: nota bajo 50 o bandera crítica; la crítica va primero", () => {
    const r = (messageId: string, score: number, flags: string[] = []) => ({ messageId, conversationId: "cv", score, flags, motivo: "m", sugerencia: "s", en: hace(1) });
    expect(evaluarReglas(hechos({ respuestasMarcadas: [r("m1", 60)] }), LUNES_MEDIODIA)).toEqual([]);
    const c = evaluarReglas(hechos({ respuestasMarcadas: [r("m1", 20), r("m2", 70, ["precio_inventado"])] }), LUNES_MEDIODIA);
    expect(c).toMatchObject([{ kind: "respuesta_deficiente", dedupeKey: "respuesta_deficiente:m2" }]);
  });
  it("resumen_semanal: lunes desde las 09:00 del tenant, con el asistente publicado", () => {
    const pub = { publicadoEn: hace(200) };
    expect(tipos(evaluarReglas(hechos(pub), new Date("2026-12-21T11:59:00Z")))).toEqual([]); // 08:59
    expect(evaluarReglas(hechos(pub), new Date("2026-12-21T12:00:00Z"))).toMatchObject([{ kind: "resumen_semanal", dedupeKey: "resumen_semanal:2026-W52" }]);
    expect(tipos(evaluarReglas(hechos(pub), new Date("2026-12-20T15:00:00Z")))).toEqual([]); // domingo
    expect(tipos(evaluarReglas(hechos(), LUNES_MEDIODIA))).toEqual([]); // sin publicar
  });
  it("la semana ISO cruza bien el año", () => {
    expect(semanaIsoDelTenant(new Date("2026-12-28T15:00:00Z"), "America/Santiago")).toBe("2026-W53");
    expect(semanaIsoDelTenant(new Date("2027-01-04T15:00:00Z"), "America/Santiago")).toBe("2027-W01");
  });
});

describe("los topes", () => {
  const z = "America/Santiago";
  const tres: Candidata[] = [
    { kind: "resumen_semanal", dedupeKey: "resumen_semanal:2026-W52", prioridad: 8, datos: {} },
    { kind: "sin_responder", dedupeKey: "sin_responder:c1", prioridad: 1, datos: {} },
    { kind: "creditos", dedupeKey: "creditos:2026-12-21", prioridad: 4, datos: {} },
  ];
  it("nunca más de 2 abiertas: con 0 abiertas salen 2 (las de más prioridad), con 1 sale 1, con 2 ninguna", () => {
    expect(tipos(filtrarCandidatas(tres, [], LUNES_MEDIODIA, z))).toEqual(["sin_responder", "creditos"]);
    expect(tipos(filtrarCandidatas(tres, [previa({ kind: "montaje_incompleto" })], LUNES_MEDIODIA, z))).toEqual(["sin_responder"]);
    expect(filtrarCandidatas(tres, [previa({ kind: "montaje_incompleto" }), previa({ kind: "tope_ia" })], LUNES_MEDIODIA, z)).toEqual([]);
  });
  it("una abierta por tipo (aunque ya pasó su enfriamiento)", () => {
    // Abierta hace 4 h: el enfriamiento de sin_responder (3 h) ya no la frena; lo único que la frena es
    // que sigue ABIERTA. Con 1 h el enfriamiento tapaba esta regla y romperla no daba rojo.
    const abierta = previa({ kind: "sin_responder", dedupeKey: "sin_responder:otro", createdAt: hace(4) });
    expect(tipos(filtrarCandidatas(tres, [abierta], LUNES_MEDIODIA, z))).toEqual(["creditos"]);
  });
  it("la misma ocurrencia nunca dos veces, en ningún estado", () => {
    for (const status of ["applied", "later", "expired", "informed"] as const) {
      const h = [previa({ kind: "creditos", dedupeKey: "creditos:2026-12-21", status, createdAt: hace(30) })];
      expect(tipos(filtrarCandidatas(tres, h, LUNES_MEDIODIA, z))).not.toContain("creditos");
    }
  });
  it("enfriamiento por tipo, también después de «Después»", () => {
    const c: Candidata[] = [{ kind: "respuesta_deficiente", dedupeKey: "respuesta_deficiente:nueva", prioridad: 2, datos: {} }];
    const h = (horas: number) => [previa({ kind: "respuesta_deficiente", dedupeKey: "respuesta_deficiente:vieja", status: "later", createdAt: hace(horas + 1), actedAt: hace(horas) })];
    expect(ENFRIAMIENTO_HORAS.respuesta_deficiente).toBe(12);
    expect(filtrarCandidatas(c, h(11), LUNES_MEDIODIA, z)).toEqual([]);
    expect(tipos(filtrarCandidatas(c, h(13), LUNES_MEDIODIA, z))).toEqual(["respuesta_deficiente"]);
  });
  it("«No me interesa» calla ese tipo 30 días", () => {
    const h = (dias: number) => [previa({ kind: "creditos", dedupeKey: "creditos:viejo", status: "dismissed", createdAt: hace(dias * 24 + 1), actedAt: hace(dias * 24) })];
    expect(tipos(filtrarCandidatas(tres, h(29), LUNES_MEDIODIA, z))).toEqual(["sin_responder", "resumen_semanal"]);
    expect(tipos(filtrarCandidatas(tres, h(31), LUNES_MEDIODIA, z))).toEqual(["sin_responder", "creditos"]);
  });
  it("una propuesta abierta vence y deja de ocupar cupo", () => {
    expect(propuestaVencida({ kind: "sin_responder", createdAt: hace(23) }, LUNES_MEDIODIA)).toBe(false);
    expect(propuestaVencida({ kind: "sin_responder", createdAt: hace(25) }, LUNES_MEDIODIA)).toBe(true);
    expect(propuestaVencida({ kind: "montaje_incompleto", createdAt: hace(71) }, LUNES_MEDIODIA)).toBe(false);
  });
});

describe("lo que dice Convi y lo que hace «Aplicar»", () => {
  const cand = (kind: Candidata["kind"], datos: Record<string, unknown> = {}): Candidata => ({ kind, dedupeKey: kind, prioridad: 1, datos });
  it("créditos: saldo y días, nunca «≈ N respuestas»; prepara el enlace (no cobra)", () => {
    const p = redactarPropuesta(cand("creditos", { evento: "credits.low", restantes: 1240, dias: 3 }));
    expect(p.texto).toContain("Te quedan 1.240 créditos");
    expect(p.texto).toContain("unos 3 días");
    expect(p.texto).not.toMatch(/≈|respuestas/);
    expect(p.accion).toEqual({ accion: "herramienta", tool: "generarEnlaceDePago", input: { tipo: "pack" } });
  });
  it("sin_responder: la acción sale del diagnóstico", () => {
    const base = cand("sin_responder", { cliente: { conversationId: "c9", contacto: "Ana", desde: hace(1) }, otros: 2 });
    const retomar = redactarPropuesta(base, { diagnostico: { causa: "bot_pausado", que: "La IA está pausada en esa conversación.", comoSeArregla: "Hay que retomarla.", herramienta: "retomarBotEnConversacion" } });
    expect(retomar.accion).toEqual({ accion: "herramienta", tool: "retomarBotEnConversacion", input: { conversacionId: "c9" } });
    expect(retomar.texto).toContain("Ana te escribió");
    expect(retomar.texto).toContain("2 clientes más");
    const asignar = redactarPropuesta(base, { diagnostico: { causa: "sin_asistente", que: "x", comoSeArregla: null, herramienta: "asignarAsistenteACanal" }, asistenteId: "a1", canalId: "ch1" });
    expect(asignar.accion).toEqual({ accion: "herramienta", tool: "asignarAsistenteACanal", input: { asistenteId: "a1", canalId: "ch1" } });
    expect(redactarPropuesta(base, { diagnostico: null }).accion).toMatchObject({ accion: "boton", payload: "/conversaciones" });
  });
  it("respuesta_deficiente: con sugerencia propone el ajuste; sin ella, pide cómo debió responder", () => {
    const r = { messageId: "m", conversationId: "c", score: 30, flags: ["precio_inventado"], motivo: "Dijo $50.000 y no está en la lista.", sugerencia: "Da solo los precios de la lista de servicios.", en: hace(1), pregunta: "¿cuánto sale?", respuesta: "Sale $50.000" };
    const con = redactarPropuesta(cand("respuesta_deficiente", { respuesta: r }));
    expect(con.texto).toContain("dio un precio que no está en tu lista");
    expect(con.accion).toEqual({ accion: "agregar_a_instrucciones", texto: r.sugerencia });
    expect(redactarPropuesta(cand("respuesta_deficiente", { respuesta: { ...r, sugerencia: null } })).accion).toMatchObject({ accion: "boton" });
  });
  it("lectura sin nada que corregir es informativa (no ocupa cupo)", () => {
    expect(redactarPropuesta(cand("primeras_conversaciones", { hito: 3 }), { lectura: { hallazgos: [], instruccion: null, resumen: "Bien." } }).accion).toBeNull();
  });
  it("montaje: conectar WhatsApp exige el clic del dueño (botón), publicar lo hace Convi", () => {
    expect(redactarPropuesta(cand("montaje_incompleto", { paso: "conectar_canal" })).accion).toMatchObject({ accion: "boton", kind: "whatsapp" });
    expect(redactarPropuesta(cand("montaje_incompleto", { paso: "publicar" })).accion).toEqual({ accion: "publicar" });
  });
  it("montaje: lo que lleva conectado sale de la fecha real del canal, no de una frase fija", () => {
    // Prod, 24-dic: un tenant con el canal conectado hace 43 días leyó «desde hace un día».
    const texto = (horas: number) => {
      const [c] = evaluarReglas(hechos({ asistenteCreadoEn: hace(horas + 48), canalConectadoEn: hace(horas) }), LUNES_MEDIODIA);
      expect(c).toMatchObject({ kind: "montaje_incompleto", datos: { paso: "publicar" } });
      return redactarPropuesta(c!).texto;
    };
    expect(texto(24)).toContain("conectado desde hace un día,");
    expect(texto(43 * 24)).toContain("conectado desde hace 6 semanas,");
    expect(texto(400 * 24)).toContain("conectado desde hace más de un año,");
    // Sin el dato (una candidata vieja) no se inventa una duración.
    const sinDato = redactarPropuesta(cand("montaje_incompleto", { paso: "publicar" })).texto;
    expect(sinDato).toContain("Tu WhatsApp ya está conectado, pero");
    expect(sinDato).not.toMatch(/desde hace/);
  });
  it("haceCuanto: días, semanas, meses y años", () => {
    const tabla: Array<[number, string]> = [
      [0.5, "un día"],
      [1, "un día"],
      [1.9, "un día"],
      [2, "2 días"],
      [13, "13 días"],
      [14, "2 semanas"],
      [43, "6 semanas"],
      [59, "8 semanas"],
      [60, "2 meses"],
      [364, "12 meses"],
      [365, "más de un año"],
      [400, "más de un año"],
      [800, "más de 2 años"],
    ];
    for (const [dias, esperado] of tabla) expect([dias, haceCuanto(dias)]).toEqual([dias, esperado]);
  });
  it("el ajuste se agrega una vez aunque se aplique dos veces", () => {
    const una = instruccionesConAjuste("Eres el asistente.", "No inventes precios.", "2026-12-21");
    expect(una).toContain("# Ajuste de Convi (2026-12-21)\nNo inventes precios.");
    expect(instruccionesConAjuste(una, "No inventes precios.", "2026-12-22")).toBe(una);
  });
  it("una sola sugerencia en el resumen, de la bandera más repetida", () => {
    expect(sugerenciaDeLaSemana(["demasiado_larga", "cierre_sin_siguiente_paso", "demasiado_larga"])).toMatch(/dos o tres frases/);
    expect(sugerenciaDeLaSemana([])).toBeNull();
  });
});

describe("lectura de las primeras conversaciones sin IA", () => {
  const conv = (pregunta: string, respuesta: string) => [
    { direction: "INBOUND" as const, text: pregunta },
    { direction: "OUTBOUND" as const, text: respuesta },
  ];
  it("tres clientes preguntaron por lo mismo y el asistente no lo sabía", () => {
    const l = leerConversacionesSinIa([
      conv("¿Tienen estacionamiento?", "No tengo esa información, lo consulto con el equipo."),
      conv("hola, hay estacionamiento cerca?", "No sé, te comunico con alguien del equipo."),
      conv("¿El estacionamiento es gratis?", "No cuento con ese dato."),
      conv("¿Atienden el sábado?", "Sí, de 10 a 14."),
    ]);
    expect(l.hallazgos[0]).toMatchObject({ tema: "estacionamiento", veces: 3 });
    expect(l.resumen).toContain("3 clientes preguntaron por «estacionamiento»");
    expect(l.instruccion).toContain("«estacionamiento»");
    expect(l.instruccion).toMatch(/no lo inventes/);
  });
  it("si respondió todo, no hay nada que proponer", () => {
    expect(leerConversacionesSinIa([conv("¿Atienden el sábado?", "Sí, de 10 a 14.")])).toMatchObject({ hallazgos: [], instruccion: null });
  });
});
