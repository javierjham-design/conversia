import { describe, expect, it } from "vitest";
import { instanteDesdePartes, partesLocales } from "./agenda-hora";

const CL = "America/Santiago";

describe("reagendar después de las 21:00 no cambia de día", () => {
  it("una cita a las 21:30 de Chile (00:30 UTC del día siguiente) abre con SU fecha", () => {
    // Antes: fecha = startsAt.slice(0, 10) → «2026-12-12» (UTC), hora 21:30 (local).
    expect(partesLocales("2026-12-12T00:30:00.000Z", CL)).toEqual({ date: "2026-12-11", time: "21:30" });
  });

  it("guardar sin tocar nada devuelve EXACTAMENTE el mismo instante", () => {
    const iso = "2026-12-12T00:30:00.000Z";
    const { date, time } = partesLocales(iso, CL);
    expect(instanteDesdePartes(date, time, CL).toISOString()).toBe(iso);
  });

  it("vale todo el día, en invierno y en verano de Chile", () => {
    for (const iso of ["2026-07-15T03:45:00.000Z", "2026-07-15T23:59:00.000Z", "2026-12-31T23:30:00.000Z", "2027-01-01T02:59:00.000Z", "2026-12-11T12:00:00.000Z"]) {
      const { date, time } = partesLocales(iso, CL);
      expect(instanteDesdePartes(date, time, CL).toISOString()).toBe(iso);
    }
  });

  it("los días del cambio de horario de Chile también hacen ida y vuelta", () => {
    // Chile atrasa en abril y adelanta en septiembre; se prueba alrededor de las dos fechas.
    for (const iso of ["2026-04-05T05:00:00.000Z", "2026-04-05T12:00:00.000Z", "2026-09-06T05:00:00.000Z", "2026-09-06T12:00:00.000Z"]) {
      const { date, time } = partesLocales(iso, CL);
      expect(instanteDesdePartes(date, time, CL).toISOString()).toBe(iso);
    }
  });

  it("la hora siempre en 24 h", () => {
    expect(partesLocales("2026-12-11T17:05:00.000Z", CL).time).toBe("14:05");
    expect(partesLocales("2026-12-11T03:00:00.000Z", CL).time).toBe("00:00");
  });
});
