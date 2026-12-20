import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  avisarTopeDiario,
  CORTESIA_TOPE_IA,
  debeAlertarSinResponder,
  diaDelTenant,
  FRASE_ALTA_DEMANDA,
  nivelDelTopeDiario,
  type DepsDelAvisoDeTope,
} from "./tope-diario-ia";

// L4 (19-dic-2026) — el tope diario de IA avisa al 80 % y al 100 %, una vez por umbral y por día
// del tenant, y al cortar el cliente recibe una frase de cortesía en vez de silencio.

function depsFalsas() {
  const marcadas = new Set<string>();
  const avisos: Array<{ eventKey: string; data: Record<string, unknown> }> = [];
  const excepciones: Array<{ severity: string; dedupeKey: string; title: string }> = [];
  const deps: DepsDelAvisoDeTope = {
    async marcarUnaVez(clave) {
      if (marcadas.has(clave)) return false;
      marcadas.add(clave);
      return true;
    },
    async notificar(e) {
      avisos.push(e);
    },
    async excepcion(e) {
      excepciones.push(e);
    },
  };
  return { deps, avisos, excepciones };
}

const TOPE = 3_000_000;
const base = { organizationId: "org-1", tope: TOPE, dia: "2026-12-19" };

describe("L4 — el nivel del tope", () => {
  it("normal bajo el 80 %, aviso desde el 80 %, alcanzado desde el 100 %", () => {
    expect(nivelDelTopeDiario(0, TOPE)).toBe("normal");
    expect(nivelDelTopeDiario(2_399_999, TOPE)).toBe("normal");
    expect(nivelDelTopeDiario(2_400_000, TOPE)).toBe("aviso");
    expect(nivelDelTopeDiario(2_999_999, TOPE)).toBe("aviso");
    expect(nivelDelTopeDiario(3_000_000, TOPE)).toBe("alcanzado");
    expect(nivelDelTopeDiario(3_200_000, TOPE)).toBe("alcanzado");
  });

  it("tope 0 es ilimitado: nunca avisa ni corta", () => {
    expect(nivelDelTopeDiario(99_000_000, 0)).toBe("normal");
  });

  it("el día es el del TENANT: las 23:30 de Chile ya son mañana en UTC", () => {
    const t = new Date("2026-12-20T02:30:00Z"); // 23:30 del 19 en Santiago (verano, UTC-3)
    expect(diaDelTenant(t, "America/Santiago")).toBe("2026-12-19");
    expect(diaDelTenant(t, "UTC")).toBe("2026-12-20");
    expect(diaDelTenant(t, "Zona/Inventada")).toBe("2026-12-19"); // cae a Santiago
  });
});

describe("L4 — los avisos, una vez por umbral y por día", () => {
  it("al 80 %: un aviso al dueño y una excepción en aviso, con los números", async () => {
    const f = depsFalsas();
    expect(await avisarTopeDiario(f.deps, { ...base, nivel: "aviso", gastado: 2_450_000 })).toBe(true);
    expect(f.avisos).toEqual([{ eventKey: "ai.budget_warning", organizationId: "org-1", data: { pct: 81, usados: "2.450.000", tope: "3.000.000" } }]);
    expect(f.excepciones).toMatchObject([{ type: "tope_ia_tenant", severity: "warning", dedupeKey: "2026-12-19:aviso" }]);
  });

  it("el mismo umbral el mismo día no se repite, aunque lleguen 50 turnos (o dos réplicas)", async () => {
    const f = depsFalsas();
    for (let i = 0; i < 50; i++) await avisarTopeDiario(f.deps, { ...base, nivel: "aviso", gastado: 2_500_000 + i });
    expect(f.avisos).toHaveLength(1);
    expect(f.excepciones).toHaveLength(1);
  });

  it("80 % y 100 % son independientes: uno de cada uno", async () => {
    const f = depsFalsas();
    await avisarTopeDiario(f.deps, { ...base, nivel: "aviso", gastado: 2_500_000 });
    await avisarTopeDiario(f.deps, { ...base, nivel: "alcanzado", gastado: 3_100_000 });
    await avisarTopeDiario(f.deps, { ...base, nivel: "alcanzado", gastado: 3_200_000 });
    expect(f.avisos.map((a) => a.eventKey)).toEqual(["ai.budget_warning", "ai.budget_reached"]);
    expect(f.excepciones.map((e) => e.severity)).toEqual(["warning", "critical"]);
  });

  it("al día siguiente vuelve a avisar", async () => {
    const f = depsFalsas();
    await avisarTopeDiario(f.deps, { ...base, nivel: "alcanzado", gastado: 3_000_000 });
    await avisarTopeDiario(f.deps, { ...base, dia: "2026-12-20", nivel: "alcanzado", gastado: 3_000_000 });
    expect(f.avisos).toHaveLength(2);
  });

  it("normal no avisa nada", async () => {
    const f = depsFalsas();
    expect(await avisarTopeDiario(f.deps, { ...base, nivel: "normal", gastado: 10 })).toBe(false);
    expect(f.avisos).toHaveLength(0);
  });

  it("el porcentaje nunca pasa de 100 aunque se haya pasado del tope", async () => {
    const f = depsFalsas();
    await avisarTopeDiario(f.deps, { ...base, nivel: "alcanzado", gastado: 3_600_000 });
    expect(f.avisos[0].data.pct).toBe(100);
  });
});

describe("L4 — el scan de sin-responder sigue a la conversación cortada por el tope", () => {
  const ahora = new Date("2026-12-19T15:00:00Z");
  const marcada = { esperaHumana: { motivo: CORTESIA_TOPE_IA, desde: "2026-12-19T14:50:00Z" } };
  const cortesia = { direction: "OUTBOUND", payload: { cortesia: CORTESIA_TOPE_IA } };
  const cliente = { direction: "INBOUND", payload: {} };
  const humano = { direction: "OUTBOUND", payload: {} };

  it("la regla de siempre: IA encendida y lo último es del cliente", () => {
    expect(debeAlertarSinResponder({ aiEnabled: true, meta: {}, ultimo: cliente }, ahora)).toBe(true);
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: {}, ultimo: cliente }, ahora)).toBe(false);
    expect(debeAlertarSinResponder({ aiEnabled: true, meta: {}, ultimo: null }, ahora)).toBe(false);
  });

  it("cortada por el tope: alerta aunque la IA esté apagada y lo último sea la frase de cortesía", () => {
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: marcada, ultimo: cortesia }, ahora)).toBe(true);
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: marcada, ultimo: cliente }, ahora)).toBe(true);
  });

  it("en cuanto responde una persona, deja de alertar", () => {
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: marcada, ultimo: humano }, ahora)).toBe(false);
  });

  it("una frase de cortesía sin la marca de la conversación no alcanza (y viceversa con otro motivo)", () => {
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: {}, ultimo: cortesia }, ahora)).toBe(false);
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: { esperaHumana: { motivo: "otro", desde: marcada.esperaHumana.desde } }, ultimo: cortesia }, ahora)).toBe(false);
  });

  it("la marca vence a las 24 h: no alerta por siempre una conversación que ya atiende alguien", () => {
    const vieja = { esperaHumana: { motivo: CORTESIA_TOPE_IA, desde: "2026-12-18T14:00:00Z" } };
    expect(debeAlertarSinResponder({ aiEnabled: false, meta: vieja, ultimo: cliente }, ahora)).toBe(false);
  });
});

describe("L4 — el turno usa la frase y la marca", () => {
  it("la frase de cortesía es la del encargo, sin prometer una persona en un minuto", () => {
    expect(FRASE_ALTA_DEMANDA).toMatch(/alta demanda/);
    expect(FRASE_ALTA_DEMANDA).toMatch(/te escribimos en breve/);
  });

  it("agent-turn corta con la frase de alta demanda y la marca de cortesía, y avisa antes", () => {
    const src = readFileSync(join(__dirname, "agent-turn.ts"), "utf8");
    expect(src).toMatch(/pauseAiWithFallback\(organizationId, conversationId, motivo, \{ text: FRASE_ALTA_DEMANDA, cortesia: CORTESIA_TOPE_IA \}\)/);
    expect(src.indexOf("avisarTopeDiario(depsDelAvisoDeTope()")).toBeLessThan(src.indexOf("text: FRASE_ALTA_DEMANDA"));
  });

  it("el scan de sin-responder ya no filtra por aiEnabled en la consulta y decide con la regla", () => {
    const src = readFileSync(join(__dirname, "reliability-monitor.ts"), "utf8");
    const desde = src.indexOf("admin.conversation.findMany");
    const filtro = src.slice(src.indexOf("where: {", desde), src.indexOf("select:", desde));
    expect(filtro).toMatch(/status: "OPEN"/);
    expect(filtro).not.toMatch(/aiEnabled/);
    expect(src).toMatch(/debeAlertarSinResponder\(\{ aiEnabled: c\.aiEnabled, meta: c\.meta, ultimo: last \}\)/);
  });
});
