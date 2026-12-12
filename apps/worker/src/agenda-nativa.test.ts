import { describe, expect, it, onTestFinished, vi } from "vitest";
import { computeNativeSlots } from "@conversia/scheduling";
import { bloquesDeTrabajo, ocupadasDeCitas, profesionalDeCita, profesionalesQueAtienden } from "./agenda-nativa";

/**
 * LA AGENDA NATIVA leída desde la base. Tres defectos de la prueba funcional del 3-dic-2026, los
 * tres invisibles con el proveedor de IA de juguete:
 *
 *  1. Las citas del bot se guardaban sin `professional_id` y lo ocupado se armaba con las que lo
 *     tenían: NINGUNA hora agendada por WhatsApp quedaba ocupada.
 *  2. Convi guardaba el horario del profesional con días en texto ("mon") y el motor compara
 *     números: el profesional quedaba sin horas.
 *  3. El "Recurso de ejemplo" del paquete del rubro atendía a clientes reales.
 */

describe("lo ocupado incluye las citas que agendó el bot", () => {
  const cita = (p: Partial<{ professionalId: string | null; meta: unknown }>) => ({
    professionalId: null,
    meta: {},
    startsAt: new Date("2026-12-10T19:00:00.000Z"),
    endsAt: new Date("2026-12-10T19:30:00.000Z"),
    ...p,
  });

  it("EL DEFECTO: una cita con el profesional SOLO en meta ocupa la hora igual", () => {
    expect(ocupadasDeCitas([cita({ meta: { professionalExternalId: "pro-1" } })])).toEqual([
      { professionalId: "pro-1", start: "2026-12-10T19:00:00.000Z", end: "2026-12-10T19:30:00.000Z" },
    ]);
  });

  it("la columna manda sobre meta cuando están las dos", () => {
    expect(profesionalDeCita({ professionalId: "col", meta: { professionalExternalId: "meta" } })).toBe("col");
  });

  it("una cita sin profesional en ningún lado no ocupa a nadie (no se inventa)", () => {
    expect(ocupadasDeCitas([cita({})])).toEqual([]);
  });

  it("y el motor deja de ofrecer esa hora", () => {
    // El reloj se FIJA antes del día de la cita: el motor solo ofrece horas futuras, y con la
    // fecha escrita a mano la prueba caducó el 11-dic-2026 y tumbó main para todos los PR (la
    // misma trampa que #701 arregló en scheduling-dedup).
    vi.useFakeTimers({ now: new Date("2026-12-01T12:00:00-03:00") });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // De punta a punta con el motor real: la hora agendada por el bot ya no sale como libre.
    const base = { fromDate: "2026-12-10", toDate: "2026-12-10", workBlocks: [{ day: 4, start: "15:00", end: "17:00" }], durationMin: 30, slotStepMin: 30, minAdvanceMin: 0, timeZone: "America/Santiago" };
    // El motor devuelve la hora con su desfase local ("…T16:00:00-03:00"): se compara el instante.
    const libres = computeNativeSlots({ ...base, busy: [] }).map((s) => new Date(s.start).getTime());
    const conCita = computeNativeSlots({ ...base, busy: ocupadasDeCitas([cita({ meta: { professionalExternalId: "pro-1" } })]) }).map((s) => new Date(s.start).getTime());
    const laHora = Date.parse("2026-12-10T19:00:00.000Z");
    expect(libres).toContain(laHora);
    expect(conCita).not.toContain(laHora);
    expect(conCita.length).toBe(libres.length - 1);
  });
});

describe("el horario del profesional se lee como venga guardado", () => {
  it("números 0-6 tal cual", () => {
    expect(bloquesDeTrabajo([{ day: 2, start: "10:00", end: "19:00" }])).toEqual([{ day: 2, start: "10:00", end: "19:00" }]);
  });

  it("EL DEFECTO: los días en texto que guardaba Convi ('mon'…'sun') vuelven a contar", () => {
    const convi = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].map((day) => ({ day, start: "10:00", end: "19:00" }));
    expect(bloquesDeTrabajo(convi).map((b) => b.day)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("también en castellano, con o sin tilde", () => {
    expect(bloquesDeTrabajo([{ day: "miércoles", start: "9:00", end: "13:00" }, { day: "Sábado", start: "10:00", end: "14:00" }])).toEqual([
      { day: 3, start: "09:00", end: "13:00" },
      { day: 6, start: "10:00", end: "14:00" },
    ]);
  });

  it("lo que no se entiende se DESCARTA en vez de inventar un día u hora", () => {
    expect(bloquesDeTrabajo([{ day: "feriado", start: "10:00", end: "12:00" }, { day: 1, start: "19:00", end: "10:00" }, { day: 9, start: "10:00", end: "12:00" }, null, "x"])).toEqual([]);
    expect(bloquesDeTrabajo(undefined)).toEqual([]);
  });
});

describe("el recurso de ejemplo no atiende a clientes reales", () => {
  it("queda fuera de la agenda que ve el cliente", () => {
    const pros = [
      { id: "ej", meta: { isExample: true } },
      { id: "pedro", meta: { workingHours: [] } },
      { id: "sin-meta", meta: null },
    ];
    expect(profesionalesQueAtienden(pros).map((p) => p.id)).toEqual(["pedro", "sin-meta"]);
  });
});
