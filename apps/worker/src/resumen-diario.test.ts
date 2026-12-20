import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TIPOS_DEL_VIGILANTE, alertaDeExcepcion } from "./alertas-inmediatas";
import { armarResumen, enChile, tocaResumen, type DatosDelResumen } from "./resumen-diario";

/**
 * VIGILANTE V5 (ADR-26) — el resumen de las 08:00 y la alerta inmediata de lo crítico.
 *
 * Las dos pruebas que pide el documento: un día sin incidentes DICE que no hubo (ni manda vacío ni se
 * calla), y un día con 3 críticos los lista primero.
 */
const T = new Date("2026-12-19T11:05:00Z"); // 08:05 en Chile (horario de verano, UTC-3)
const base = (over: Partial<DatosDelResumen> = {}): DatosDelResumen => ({
  fecha: "viernes, 19 de diciembre",
  desde: new Date(T.getTime() - 86_400_000),
  hasta: T,
  salud: { api5xx: 0, jobsFallidos: 0, entrantes: 340, respondidosBot: 322, horasConDatos: 24 },
  incidentes: [],
  autocorreccion: { modo: "actuando", hechas: 0, enSeco: 0, resueltas: 0, escaladas: 0, acciones: [] },
  calidad: [],
  peores: [],
  pendientes: { critical: 0, warning: 0, info: 0, criticas: [] },
  canarios: null,
  bateria: null,
  urlVigilante: "https://app.conversia.cl/admin/vigilante",
  ...over,
});
const inc = (severity: string, title: string, minutos: number) => ({ severity, title, orgName: "Barbería Sur", createdAt: new Date(T.getTime() - minutos * 60_000), status: "open" });

describe("un día sin incidentes", () => {
  const r = armarResumen(base());
  it("lo dice en el asunto y en el cuerpo (no manda vacío ni se calla)", () => {
    expect(r.asunto).toBe("✅ Vigilante: sin incidentes en 24 h · viernes, 19 de diciembre");
    expect(r.texto).toContain("No hubo incidentes en las últimas 24 horas.");
    expect(r.texto).toContain("Ningún error 5xx de la API ni trabajos fallidos.");
    expect(r.texto).toContain("No hizo falta corregir nada.");
    expect(r.texto).toContain("Nada pendiente en la cola de excepciones.");
    expect(r.texto).toContain("No hubo respuestas juzgadas en las últimas 24 horas.");
  });
  it("trae siempre el enlace al vigilante", () => expect(r.html).toContain('href="https://app.conversia.cl/admin/vigilante"'));
});

describe("un día con 3 críticos", () => {
  const r = armarResumen(
    base({
      incidentes: [inc("warning", "Aviso A", 10), inc("critical", "Crítico 1", 300), inc("info", "Info", 5), inc("critical", "Crítico 2", 20), inc("warning", "Aviso B", 400), inc("critical", "Crítico 3", 60)],
      pendientes: { critical: 2, warning: 1, info: 0, criticas: [{ title: "Crítico 1", orgName: "Barbería Sur" }] },
    }),
  );
  it("el asunto los cuenta", () => expect(r.asunto).toBe("🚨 Vigilante: 3 incidentes críticos en 24 h · viernes, 19 de diciembre"));
  it("los lista PRIMERO (antes de los avisos), del más nuevo al más viejo", () => {
    const pos = (t: string) => r.texto.indexOf(t);
    expect(pos("Crítico 2")).toBeLessThan(pos("Crítico 3"));
    expect(pos("Crítico 3")).toBeLessThan(pos("Crítico 1"));
    expect(pos("Crítico 1")).toBeLessThan(pos("Aviso A"));
    expect(pos("Aviso B")).toBeLessThan(pos("Info"));
  });
  it("y los pendientes de una persona al final", () => {
    expect(r.texto).toContain("Abiertas: 2 críticas · 1 aviso · 0 informativas.");
  });
});

describe("el resto del resumen", () => {
  it("un solo crítico: en singular", () => {
    expect(armarResumen(base({ incidentes: [inc("critical", "X", 1)] })).asunto).toBe("🚨 Vigilante: 1 incidente crítico en 24 h · viernes, 19 de diciembre");
  });
  it("solo avisos (sin críticos): el asunto lo dice", () => {
    expect(armarResumen(base({ incidentes: [inc("warning", "Aviso", 10)] })).asunto).toBe("⚠️ Vigilante: 1 aviso en 24 h, ninguno crítico · viernes, 19 de diciembre");
  });
  it("autocorrección en seco: dice que solo anota, y cuánto habría hecho", () => {
    const t = armarResumen(base({ autocorreccion: { modo: "en_seco", hechas: 0, enSeco: 3, resueltas: 0, escaladas: 0, acciones: [{ rule: "job_transitorio", target: "x", result: "en_seco", resolved: null }] } })).texto;
    expect(t).toContain("La autocorrección está EN SECO");
    expect(t).toContain("Habría actuado 3 veces.");
    expect(t).toContain("· job con error transitorio: 1");
  });
  it("lo que no resolvió se dice", () => {
    expect(armarResumen(base({ autocorreccion: { modo: "actuando", hechas: 4, enSeco: 0, resueltas: 3, escaladas: 1, acciones: [] } })).texto).toContain("4 acciones automáticas: 3 resolvieron, 1 no resolvió y se escaló.");
    expect(armarResumen(base({ autocorreccion: { modo: "actuando", hechas: 1, enSeco: 0, resueltas: 1, escaladas: 0, acciones: [] } })).texto).toContain("1 acción automática: 1 resolvió.");
  });
  it("las peores respuestas traen la conversación, el motivo, la sugerencia y el enlace; y que el agente no se tocó", () => {
    const r = armarResumen(
      base({ peores: [{ id: "rev1", orgName: "Dental Norte", score: 40, flags: ["precio_inventado"], motivo: "Dio $10.000 y es $12.000.", sugerencia: "Citar la lista de precios.", turnos: [{ rol: "Cliente", texto: "¿Cuánto sale la limpieza?" }], respuesta: "Sale $10.000" }] }),
    );
    expect(r.texto).toContain("Dental Norte · 40/100 · precio_inventado");
    expect(r.texto).toContain("Cliente: ¿Cuánto sale la limpieza?");
    expect(r.texto).toContain("Bot: Sale $10.000");
    expect(r.texto).toContain("Sugerencia: Citar la lista de precios.");
    expect(r.html).toContain("https://app.conversia.cl/admin/vigilante/revision/rev1");
    expect(r.texto).toContain("El vigilante no cambia ningún agente");
  });
  it("canario: los que fallan por nombre; una pasada que no revisó a nadie no dice «los 0 responden bien»", () => {
    expect(armarResumen(base({ canarios: { ok: 8, corridos: 9, fallan: ["Dental Norte"] } })).texto).toContain("8 de 9 responden bien; fallan: Dental Norte.");
    const vacio = armarResumen(base({ canarios: { ok: 0, corridos: 0, fallan: [] } })).texto;
    expect(vacio).not.toContain("los 0 responden bien");
    expect(vacio).toContain("no revisó a ningún tenant");
  });

  it("pocas horas con métricas: lo advierte (el worker pudo estar caído)", () => {
    expect(armarResumen(base({ salud: { api5xx: 0, jobsFallidos: 0, entrantes: 0, respondidosBot: 0, horasConDatos: 6 } })).texto).toContain("solo 6 de 24 horas tienen métricas");
  });
  it("escapa el HTML de lo que viene de los clientes", () => {
    const r = armarResumen(base({ incidentes: [{ ...inc("critical", "<script>alert(1)</script>", 1) }] }));
    expect(r.html).not.toContain("<script>");
    expect(r.html).toContain("&lt;script&gt;");
  });
  it("legible en el celular: un solo bloque de 560 px, sin tablas ni imágenes", () => {
    const r = armarResumen(base({ incidentes: [inc("critical", "X", 1)] }));
    expect(r.html).toContain("max-width:560px");
    expect(r.html).not.toMatch(/<table|<img/);
  });
});

describe("a qué hora sale", () => {
  it("la fecha y la hora son las de CHILE", () => {
    expect(enChile(new Date("2026-12-19T02:30:00Z"))).toMatchObject({ fecha: "2026-12-18", hora: 23 });
    expect(enChile(T)).toMatchObject({ fecha: "2026-12-19", hora: 8 });
  });
  it("desde las 08:00 de Chile, una vez por día", () => {
    expect(tocaResumen(new Date("2026-12-19T10:59:00Z"), false)).toBe(false); // 07:59
    expect(tocaResumen(new Date("2026-12-19T11:00:00Z"), false)).toBe(true); // 08:00
    expect(tocaResumen(new Date("2026-12-19T18:00:00Z"), false)).toBe(true); // el worker estuvo caído: sale igual ese día
    expect(tocaResumen(new Date("2026-12-19T11:00:00Z"), true)).toBe(false); // ya salió
  });
  it("en invierno (UTC-4) sigue saliendo a las 08:00 de Chile", () => {
    expect(enChile(new Date("2027-06-15T12:00:00Z")).hora).toBe(8);
  });
});

describe("alerta inmediata solo de lo crítico del vigilante", () => {
  it("los tipos son los del vigilante (los demás módulos avisan por su cuenta)", () => {
    expect([...TIPOS_DEL_VIGILANTE].sort()).toEqual(["bateria_vendedor", "bot_calidad_baja", "bot_falla_critica", "canario_tenant", "vigilante_tope_alcanzado"]);
  });
  it("una alerta por excepción (dedupe por su id), crítica, con el detalle", () => {
    expect(alertaDeExcepcion({ id: "e1", type: "bot_falla_critica", title: "El bot de X inventó un precio", detail: "Cliente: …", orgName: "X" })).toEqual({
      summary: "El bot de X inventó un precio",
      description: "X.\nCliente: …\n\nEn la cola de excepciones y en /admin/vigilante.",
      severity: "critical",
      dedupeKey: "exc:e1",
    });
  });
  it("solo críticas: la consulta filtra por severidad", () => {
    const fuente = readFileSync(join(__dirname, "alertas-inmediatas.ts"), "utf8");
    expect(fuente).toContain('severity: "critical", type: { in: [...TIPOS_DEL_VIGILANTE] }');
  });
  it("el worker arranca el resumen y las alertas, y los apaga en el cierre", () => {
    const main = readFileSync(join(__dirname, "main.ts"), "utf8");
    for (const s of ["startResumenDiario(connection)", "startAlertasInmediatas(connection)"]) expect(main).toContain(s);
    expect(main).toMatch(/\n\s+stopResumenDiario\(\);/);
    expect(main).toMatch(/\n\s+stopAlertasInmediatas\(\);/);
  });
});
