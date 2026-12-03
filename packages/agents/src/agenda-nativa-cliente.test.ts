import { describe, expect, it } from "vitest";
import { ToolRegistry, buildCoreTools } from "./index.js";

/**
 * LO QUE EL CLIENTE FINAL PUEDE HACER CON SU HORA, con la agenda nativa de Conversia.
 *
 * Encontrado en la prueba funcional del 3-dic-2026 con IA real:
 *  1. La reserva DEFINITIVA (`recordAppointment`) puede descubrir que otra persona se quedó con la
 *     hora entre la consulta y la reserva. El bot no puede confirmarle al cliente una hora que no
 *     quedó guardada.
 *  2. La agenda nativa dice "hora ocupada" con sus palabras ("doble reserva evitada"); sin
 *     reconocerlas, el error llegaba crudo al modelo.
 *  3. No había forma de CANCELAR: "le aviso al equipo" y la hora seguía tomada.
 */

const DAY = "2026-12-21";

function makeScheduling() {
  const appts: Array<{ id: string; clinicId: string; professionalId: string; patient: any; start: string; end: string; status: string }> = [];
  const canceladas: Array<{ id: string; reason?: string }> = [];
  let seq = 0;
  let fallaCreacion: string | null = null;
  return {
    appts,
    canceladas,
    kind: "native" as const,
    fallarCreacion(msg: string) {
      fallaCreacion = msg;
    },
    async getProfessionals() {
      return [{ id: "p1", name: "Camila", specialty: null }];
    },
    async getAvailableSlots(q: { professionalId?: string }) {
      const pid = q.professionalId ?? "p1";
      return [
        { start: `${DAY}T13:00:00.000Z`, end: `${DAY}T13:30:00.000Z`, professionalId: pid, clinicId: "c" },
        { start: `${DAY}T14:00:00.000Z`, end: `${DAY}T14:30:00.000Z`, professionalId: pid, clinicId: "c" },
      ];
    },
    async createAppointment(input: any) {
      if (fallaCreacion) throw new Error(fallaCreacion);
      const appt = { id: `a${++seq}`, clinicId: input.clinicId, professionalId: input.professionalId, patient: input.patient, start: input.start, end: input.end, status: "pending" };
      appts.push(appt);
      return appt;
    },
    async getPatientAppointments() {
      return appts.filter((a) => a.status !== "cancelled");
    },
    async updateAppointment(id: string, changes: any) {
      const a = appts.find((x) => x.id === id)!;
      Object.assign(a, changes);
      return a;
    },
    async cancelAppointment(id: string, reason?: string) {
      const a = appts.find((x) => x.id === id)!;
      a.status = "cancelled";
      canceladas.push({ id, reason });
      return a;
    },
  };
}

function makeCtx(scheduling: ReturnType<typeof makeScheduling>, conversationId: string, opts: { reservaRechazada?: boolean } = {}) {
  const notas: string[] = [];
  const handoffs: string[] = [];
  const services = {
    scheduling,
    notas,
    handoffs,
    async contactInfo() {
      return { firstName: "Ana", lastName: "Pérez", phone: "+56990000001" };
    },
    async updateContactFields() {
      return { updated: [] as string[] };
    },
    async recordAppointment() {
      if (opts.reservaRechazada) throw new Error("slot_taken: esa hora la acaba de tomar otra persona");
    },
    async addInternalNote(n: string) {
      notas.push(n);
    },
    async requestHumanHandoff(r: string) {
      handoffs.push(r);
    },
  };
  return { organizationId: "org1", conversationId, clinicId: "c", agentName: "Recepción", brandName: "Conversia", services } as any;
}

function registro() {
  const reg = new ToolRegistry();
  for (const t of buildCoreTools()) reg.register(t);
  return reg;
}

async function primeraHora(reg: ToolRegistry, ctx: any) {
  const r = await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctx);
  expect(r.isError).toBe(false);
  return (JSON.parse(r.content).horas as { id: string }[])[0]!;
}

describe("reservar: la hora tiene que quedar GUARDADA antes de confirmarla", () => {
  it("si la reserva definitiva dice que otra persona la tomó, NO se confirma nada", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = makeCtx(sched, "c-tomada", { reservaRechazada: true });
    const hora = await primeraHora(reg, ctx);
    const r = await reg.execute("createAppointment", { slotId: hora.id }, ctx);
    const out = JSON.parse(r.content);
    expect(out.ok).toBeUndefined();
    expect(out.error).toMatch(/otra persona/);
    expect(out.error).toMatch(/getAvailability/);
  });

  it("y el bot puede volver a intentar con otra hora en la misma conversación", async () => {
    // El candado anti-doble-cita por conversación NO puede quedar puesto con una cita que no
    // se guardó: el siguiente intento devolvería la hora fantasma como "ya agendada".
    const sched = makeScheduling();
    const reg = registro();
    const ctxMalo = makeCtx(sched, "c-reintento", { reservaRechazada: true });
    const hora = await primeraHora(reg, ctxMalo);
    await reg.execute("createAppointment", { slotId: hora.id }, ctxMalo);
    const ctxBueno = makeCtx(sched, "c-reintento");
    const otra = (JSON.parse((await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctxBueno)).content).horas as { id: string }[])[1]!;
    const out = JSON.parse((await reg.execute("createAppointment", { slotId: otra.id }, ctxBueno)).content);
    expect(out.ok).toBe(true);
    expect(out.alreadyBooked).toBeUndefined();
  });

  it("el 'doble reserva evitada' de la agenda nativa se traduce a 'esa hora está ocupada'", async () => {
    const sched = makeScheduling();
    sched.fallarCreacion("El horario ya no está disponible (doble reserva evitada)");
    const reg = registro();
    const ctx = makeCtx(sched, "c-nativa");
    const hora = await primeraHora(reg, ctx);
    const r = await reg.execute("createAppointment", { slotId: hora.id }, ctx);
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content).error).toMatch(/ocupada/);
  });
});

describe("cancelarCita", () => {
  const sembrar = (sched: ReturnType<typeof makeScheduling>, id: string, hora: number) =>
    sched.appts.push({ id, clinicId: "c", professionalId: "p1", patient: { phone: "+56990000001" }, start: `${DAY}T${hora}:00:00.000Z`, end: `${DAY}T${hora}:30:00.000Z`, status: "pending" });

  it("con UNA hora futura, la cancela y deja nota para el equipo", async () => {
    const sched = makeScheduling();
    sembrar(sched, "x1", 15);
    const ctx = makeCtx(sched, "c-cancela");
    const out = JSON.parse((await registro().execute("cancelarCita", {}, ctx)).content);
    expect(out.ok).toBe(true);
    expect(sched.canceladas).toEqual([{ id: "x1", reason: "patient_cancel" }]);
    expect(ctx.services.notas.join(" ")).toMatch(/cancelada por el paciente/i);
  });

  it("con DOS horas futuras y sin decir cuál, PREGUNTA y no cancela ninguna", async () => {
    const sched = makeScheduling();
    sembrar(sched, "x1", 15);
    sembrar(sched, "x2", 16);
    const out = JSON.parse((await registro().execute("cancelarCita", {}, makeCtx(sched, "c-dos"))).content);
    expect(out.preguntar).toBe(true);
    expect(out.citas).toHaveLength(2);
    expect(sched.canceladas).toEqual([]);
  });

  it("un id que NO es de este paciente no cancela nada (el id lo propone el modelo)", async () => {
    const sched = makeScheduling();
    sembrar(sched, "x1", 15);
    const out = JSON.parse((await registro().execute("cancelarCita", { appointmentId: "cita-de-otro" }, makeCtx(sched, "c-ajena"))).content);
    expect(out.preguntar).toBe(true);
    expect(sched.canceladas).toEqual([]);
  });

  it("sin horas futuras no inventa una cancelación", async () => {
    const out = JSON.parse((await registro().execute("cancelarCita", {}, makeCtx(makeScheduling(), "c-nada"))).content);
    expect(out.ok).toBeUndefined();
    expect(out.message).toMatch(/no tiene horas futuras/i);
  });

  it("si la agenda no deja cancelar, deriva a una persona en vez de decir que se canceló", async () => {
    const sched = makeScheduling();
    sembrar(sched, "x1", 15);
    sched.cancelAppointment = async () => {
      throw new Error("caída");
    };
    const ctx = makeCtx(sched, "c-falla");
    const out = JSON.parse((await registro().execute("cancelarCita", {}, ctx)).content);
    expect(out.ok).toBe(false);
    expect(ctx.services.handoffs).toHaveLength(1);
  });
});

describe("reagendar en la MISMA conversación", () => {
  it("EL DEFECTO: pedir otra hora después de reservar MUEVE la cita (antes: 'no se pudo crear otra')", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = makeCtx(sched, "c-misma-conv");
    const horas = JSON.parse((await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctx)).content).horas as { id: string }[];
    const primera = JSON.parse((await reg.execute("createAppointment", { slotId: horas[0]!.id }, ctx)).content);
    expect(primera.ok).toBe(true);
    const segunda = JSON.parse((await reg.execute("createAppointment", { slotId: horas[1]!.id }, ctx)).content);
    expect(segunda.alreadyBooked).toBeUndefined();
    expect(segunda.rescheduled).toBe(true);
    expect(sched.appts).toHaveLength(1);
    expect(sched.appts[0]!.start).toBe(`${DAY}T14:00:00.000Z`);
  });

  it("y el reintento de la MISMA hora devuelve la ya creada, sin duplicar", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = makeCtx(sched, "c-reintento-misma");
    const horas = JSON.parse((await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctx)).content).horas as { id: string }[];
    await reg.execute("createAppointment", { slotId: horas[0]!.id }, ctx);
    const otra = JSON.parse((await reg.execute("createAppointment", { slotId: horas[0]!.id }, ctx)).content);
    expect(otra.alreadyBooked).toBe(true);
    expect(sched.appts).toHaveLength(1);
  });
});
