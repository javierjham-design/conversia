import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToolRegistry, buildCoreTools, horaExactaDelTexto, resolverServicio } from "./index.js";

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

// El reloj queda fijo una semana antes de DAY: con el reloj real, DAY dejó de ser futuro el 21-dic-2026
// y las horas «futuras» de estas pruebas pasaron a ser pasadas, tumbando la CI de todos los PR.
const AHORA = new Date("2026-12-14T12:00:00-03:00");
const DAY = "2026-12-21";
beforeEach(() => vi.useFakeTimers({ now: AHORA, toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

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

describe("la hora EXACTA que pide el paciente", () => {
  it.each([
    ["me das hora para el jueves a las 16:00?", "16:00"],
    ["a las 4 de la tarde", "16:00"],
    ["puedo a las 4", "16:00"],
    ["tipo 16 hrs", "16:00"],
    ["el viernes 10:30 me sirve", "10:30"],
    ["mañana a las 11 de la noche", "23:00"],
    ["a las 9 de la mañana", "09:00"],
  ])("'%s' → %s", (t, hhmm) => {
    expect(horaExactaDelTexto(t)).toBe(hhmm);
  });

  it("las CONDICIONES no son una hora exacta (las maneja el filtro)", () => {
    expect(horaExactaDelTexto("después de las 18")).toBeNull();
    expect(horaExactaDelTexto("antes de las 12")).toBeNull();
    expect(horaExactaDelTexto("hola, tienen hora esta semana?")).toBeNull();
  });

  it("un RUT, un precio o un teléfono no son una hora (ronda 4: el RUT 12.345.678-5 se leyó como las 12:34)", () => {
    expect(horaExactaDelTexto("soy Ana Pérez, RUT 12.345.678-5, cualquier día me sirve")).toBeNull();
    expect(horaExactaDelTexto("la consulta de $12.000 me sirve")).toBeNull();
    expect(horaExactaDelTexto("a las 12.30 puedo")).toBe("12:30");
    expect(horaExactaDelTexto("a las 10, me sirve")).toBe("10:00");
    expect(horaExactaDelTexto("puedo a las 10.")).toBe("10:00");
  });
});

describe("getAvailability no esconde la hora exacta pedida", () => {
  it("EL DEFECTO: con 10 horas libres ese día, las 17:00 pedidas entran en la lista aunque la muestra las dejaba afuera", async () => {
    const sched = makeScheduling();
    // 10 horas libres el mismo día, de 09:00 a 18:00 Chile (12:00 a 21:00 UTC en diciembre).
    sched.getAvailableSlots = async () =>
      Array.from({ length: 10 }, (_, i) => ({
        start: `${DAY}T${String(12 + i).padStart(2, "0")}:00:00.000Z`,
        end: `${DAY}T${String(12 + i).padStart(2, "0")}:30:00.000Z`,
        professionalId: "p1",
        clinicId: "c",
      }));
    const ctx = { ...makeCtx(sched, "c-exacta"), lastUserText: "hola, me das hora para el 21 a las 17:00?" };
    const r = JSON.parse((await registro().execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctx)).content);
    const ids = (r.horas as { id: string }[]).map((h) => h.id);
    // La muestra de un día puntual toma 3 de mañana y 3 de tarde (14, 15, 16): las 17:00 quedaban afuera.
    expect(ids.some((id) => /1700$/.test(id))).toBe(true);
    expect(JSON.stringify(r)).toMatch(/hora EXACTA que pidió el paciente/);
  });
});

describe("la cita nace CON su servicio (agenda nativa)", () => {
  const conCatalogo = (sched: ReturnType<typeof makeScheduling>, catalogo: Array<{ code: string; name: string; durationMin: number }>, conv: string) => {
    const ctx = makeCtx(sched, conv);
    ctx.services.listServices = async () => catalogo.map((c) => ({ ...c, price: 10_000, currency: "CLP", category: null }));
    return ctx;
  };

  it("EL DEFECTO: con varios servicios de distinta duración y sin saber cuál, PREGUNTA en vez de agendar 30 min a ciegas", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = conCatalogo(sched, [{ code: "mantencion", name: "Mantención", durationMin: 120 }, { code: "diagnostico", name: "Diagnóstico", durationMin: 30 }], "c-servicio");
    const hora = await primeraHora(reg, ctx);
    const out = JSON.parse((await reg.execute("createAppointment", { slotId: hora.id }, ctx)).content);
    expect(out.preguntarServicio).toBe(true);
    expect(out.servicios.map((x: { code: string }) => x.code)).toEqual(["mantencion", "diagnostico"]);
    expect(sched.appts).toHaveLength(0);
  });

  it("con UN solo servicio, la cita es de ese servicio y dura lo que dura", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = conCatalogo(sched, [{ code: "corte", name: "Corte", durationMin: 45 }], "c-unico");
    const hora = await primeraHora(reg, ctx);
    const out = JSON.parse((await reg.execute("createAppointment", { slotId: hora.id }, ctx)).content);
    expect(out.ok).toBe(true);
    expect(sched.appts[0]!.end).toBe(`${DAY}T13:45:00.000Z`);
  });
});

describe("el servicio que se consulta tiene que EXISTIR (agenda nativa)", () => {
  // Prueba funcional del 3-dic-2026: pidieron "limpieza profunda" en un negocio de Instalación y
  // Visita de diagnóstico, y el bot agendó `limpieza_profunda`, que no existe.
  const catalogo = [
    { code: "instalacion", name: "Instalación", durationMin: 120 },
    { code: "visita-diagnostico", name: "Visita de diagnóstico", durationMin: 60 },
  ];
  const ctxCon = (sched: ReturnType<typeof makeScheduling>, conv: string) => {
    const ctx = makeCtx(sched, conv);
    ctx.services.listServices = async () => catalogo.map((c) => ({ ...c, price: c.code === "instalacion" ? 0 : 20_000, currency: "CLP", category: null }));
    return ctx;
  };

  it("EL DEFECTO: un servicio inventado no trae horas; trae la lista real y la orden de no agendarlo", async () => {
    const sched = makeScheduling();
    const r = JSON.parse((await registro().execute("getAvailability", { fromDate: DAY, toDate: DAY, serviceCode: "limpieza_profunda" }, ctxCon(sched, "c-inv"))).content);
    expect(r.servicioNoExiste).toBe(true);
    expect(r.horas).toBeUndefined();
    expect(r.servicios.map((x: { code: string }) => x.code)).toEqual(["instalacion", "visita-diagnostico"]);
    // Un precio en 0 no se le pasa al modelo como precio: el dueño no lo cargó.
    expect(r.servicios[0].precio).toBeNull();
    expect(r.nota).toMatch(/NO lo agendes/);
  });

  it.each([["visita_diagnostico"], ["Visita de diagnóstico"], ["diagnostico"]])("%j se reconoce como el servicio real", async (pedido) => {
    const sched = makeScheduling();
    let consulta: { serviceId?: string } | null = null;
    const orig = sched.getAvailableSlots.bind(sched);
    sched.getAvailableSlots = async (q: any) => {
      consulta = q;
      return orig(q);
    };
    const r = JSON.parse((await registro().execute("getAvailability", { fromDate: DAY, toDate: DAY, serviceCode: pedido }, ctxCon(sched, "c-ok"))).content);
    expect(r.horas?.length).toBeGreaterThan(0);
    expect(consulta!.serviceId).toBe("visita-diagnostico");
  });

  it("una coincidencia parcial AMBIGUA no adivina", () => {
    expect(resolverServicio([{ code: "a", name: "Corte de pelo" }, { code: "b", name: "Corte + barba" }], "corte")).toBeNull();
  });
});

describe("reagendar: el bot sabe que agendar la hora nueva MUEVE la cita", () => {
  // Prueba funcional del 3-dic-2026 (kinesiología): «no puedo mover tu cita directamente», y en el
  // turno siguiente la movió con createAppointment. La lista de citas le dice cómo se mueve.
  it("getPatientAppointments explica que createAppointment mueve la cita existente", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = makeCtx(sched, "c-mover");
    const hora = await primeraHora(reg, ctx);
    await reg.execute("createAppointment", { slotId: hora.id }, ctx);
    const ctx2 = makeCtx(sched, "c-mover-2");
    ctx2.services.listContactAppointments = async () =>
      sched.appts.map((x) => ({ id: x.id, start: x.start, end: x.end, status: x.status, professionalId: x.professionalId, professionalName: null, serviceName: null, serviceId: null, durationMin: 30 }));
    const r = JSON.parse((await reg.execute("getPatientAppointments", {}, ctx2)).content);
    expect(r.citas).toHaveLength(1);
    expect(r.message).toMatch(/createAppointment: eso MUEVE la cita que ya tiene/);
  });
});

describe("la hora que el paciente ya pidió no se pierde al preguntarle el servicio", () => {
  // Ronda 4 (barbería): «sábado a las 16:00» → «¿qué servicio?» → «Corte + barba» → el bot dijo
  // «las 16:00 no están disponibles» estando libres, porque el mensaje ya no traía la hora.
  function agendaDelDia() {
    const sched = makeScheduling();
    // Un día con 10 horas: la muestra de 6 deja afuera las 16:00.
    sched.getAvailableSlots = async (q: any) =>
      ["12:00", "12:30", "13:00", "13:30", "14:00", "17:00", "17:30", "18:00", "18:30", "19:00"].map((h) => {
        const ini = new Date(`${DAY}T${h}:00.000Z`);
        return { start: ini.toISOString(), end: new Date(ini.getTime() + 30 * 60000).toISOString(), professionalId: q.professionalId ?? "p1", clinicId: "c", serviceId: q.serviceId };
      });
    return sched;
  }
  const catalogo = [
    { code: "corte-barba", name: "Corte + barba", durationMin: 45 },
    { code: "corte", name: "Corte de pelo", durationMin: 30 },
  ];
  const ctxDe = (sched: ReturnType<typeof makeScheduling>, conv: string, texto: string) => {
    const ctx = { ...makeCtx(sched, conv), lastUserText: texto };
    ctx.services.listServices = async () => catalogo.map((c) => ({ ...c, price: 10_000, currency: "CLP", category: null }));
    return ctx;
  };

  it("EL DEFECTO: tras preguntar el servicio, la consulta siguiente trae la hora pedida y dice que está libre", async () => {
    const sched = agendaDelDia();
    const reg = registro();
    // 16:00 de Chile en diciembre = 19:00 UTC.
    const t1 = JSON.parse((await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctxDe(sched, "c-memo", "me das hora el 21 a las 16:00?"))).content);
    const id1 = (t1.horas as { id: string }[]).find((h) => /1600$/.test(h.id))!.id;
    const pregunta = JSON.parse((await reg.execute("createAppointment", { slotId: id1 }, ctxDe(sched, "c-memo", "me das hora el 21 a las 16:00?"))).content);
    expect(pregunta.preguntarServicio).toBe(true);
    const t2 = JSON.parse((await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY, serviceCode: "corte-barba" }, ctxDe(sched, "c-memo", "Corte + barba, por favor"))).content);
    expect((t2.horas as { id: string }[]).some((h) => /1600$/.test(h.id))).toBe(true);
    expect(JSON.stringify(t2.nota)).toMatch(/hora EXACTA que pidió el paciente .* ESTÁ LIBRE/);
  });

  it("otra conversación no hereda la hora", async () => {
    const sched = agendaDelDia();
    const reg = registro();
    await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctxDe(sched, "c-uno", "a las 16:00 porfa"));
    const otra = JSON.parse((await reg.execute("getAvailability", { fromDate: DAY, toDate: DAY }, ctxDe(sched, "c-dos", "hola, hay hora?"))).content);
    expect(JSON.stringify(otra.nota ?? "")).not.toMatch(/hora EXACTA/);
  });
});

describe("el servicio se dice en la misma reserva (ronda 5, medspa)", () => {
  const catalogo = [
    { code: "evaluacion", name: "Evaluación médica", durationMin: 30 },
    { code: "laser", name: "Sesión láser (zona)", durationMin: 40 },
    { code: "botox", name: "Toxina botulínica (zona)", durationMin: 30 },
  ];
  const ctxDe = (sched: ReturnType<typeof makeScheduling>, conv: string) => {
    const ctx = makeCtx(sched, conv);
    ctx.services.listServices = async () => catalogo.map((c) => ({ ...c, price: 80_000, currency: "CLP", category: null }));
    return ctx;
  };

  it("EL DEFECTO: tras «¿qué servicio?», la misma hora con serviceCode agenda ESE servicio con su duración", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = ctxDe(sched, "c-laser");
    const hora = await primeraHora(reg, ctx);
    const pregunta = JSON.parse((await reg.execute("createAppointment", { slotId: hora.id }, ctx)).content);
    expect(pregunta.preguntarServicio).toBe(true);
    expect(pregunta.nota).toMatch(/MISMO slotId y serviceCode/);
    const out = JSON.parse((await reg.execute("createAppointment", { slotId: hora.id, serviceCode: "Sesión láser" }, ctx)).content);
    expect(out.ok).toBe(true);
    expect(sched.appts[0]!.end).toBe(`${DAY}T13:40:00.000Z`);
  });

  it("un serviceCode que no existe no agenda nada y trae la lista real", async () => {
    const sched = makeScheduling();
    const reg = registro();
    const ctx = ctxDe(sched, "c-nada");
    const hora = await primeraHora(reg, ctx);
    const out = JSON.parse((await reg.execute("createAppointment", { slotId: hora.id, serviceCode: "limpieza_profunda" }, ctx)).content);
    expect(out.servicioNoExiste).toBe(true);
    expect(sched.appts).toHaveLength(0);
  });

  it.each([
    ["sesion_laser_cara", "laser"],
    ["botox en la frente", "botox"],
    ["limpieza_profunda", null],
  ])("resolverServicio(%j) → %s", (pedido, code) => {
    expect(resolverServicio(catalogo, pedido)?.code ?? null).toBe(code);
  });
});
