import { describe, expect, it } from "vitest";
import { estadoDelResumenDiario } from "../src/platform/vigilante-resumen";

/**
 * VIGILANTE V5 (ADR-26) — la pantalla avisa si el resumen de las 08:00 no salió: un resumen que deja
 * de llegar no se nota en la bandeja (nadie extraña un correo), así que lo tiene que decir el vigilante.
 */
const AHORA = Date.parse("2026-12-19T15:00:00Z");

describe("estado del resumen diario", () => {
  it("salió esta mañana: verde con el asunto", () => {
    const e = estadoDelResumenDiario({ ts: Date.parse("2026-12-19T11:00:30Z"), asunto: "✅ Vigilante: sin incidentes", ok: true }, AHORA);
    expect(e.semaforo).toBe("verde");
    expect(e.texto).toContain("«✅ Vigilante: sin incidentes»");
    expect(e.texto).toContain("08:00");
  });
  it("el último no salió (sin correo o sin Resend): rojo y qué revisar", () => {
    expect(estadoDelResumenDiario({ ts: AHORA - 3_600_000, asunto: "x", ok: false }, AHORA)).toEqual({ semaforo: "rojo", texto: "El último no salió: revisa OPS_ALERT_EMAIL y RESEND_API_KEY en el worker" });
  });
  it("hace más de 26 h que no sale: rojo", () => {
    expect(estadoDelResumenDiario({ ts: AHORA - 30 * 3_600_000, asunto: "x", ok: true }, AHORA).semaforo).toBe("rojo");
  });
  it("nunca salió: gris, con la hora a la que sale", () => {
    expect(estadoDelResumenDiario(null, AHORA)).toEqual({ semaforo: "gris", texto: "Todavía no salió ninguno (sale a las 08:00 de Chile)" });
  });
});
