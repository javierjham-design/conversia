import { withTenant } from "@conversia/database";
import type { NativeSchedulingProvider } from "@conversia/scheduling";
import type { CreateAppointmentInput, SchedAppointment, SchedulingProvider } from "@conversia/types";

/**
 * LA AGENDA NATIVA, CON LA BASE DETRÁS.
 *
 * Es la agenda de TODA cuenta de Conversia que no conecta un sistema externo, o sea de casi
 * todas. `NativeSchedulingProvider` (packages/scheduling) sabe calcular horas libres y validar
 * una reserva contra lo que se le cargó; lo que NO sabía hacer —la "Fase 2" que quedó
 * pendiente— es todo lo que toca una cita YA HECHA: listarla, moverla, cancelarla, confirmarla.
 * Esos métodos lanzaban "aún no está disponible en la agenda nativa; deriva al equipo".
 *
 * Lo que eso significaba con un cliente de verdad (prueba funcional del 3-dic-2026):
 *  - REAGENDAR creaba una SEGUNDA cita y dejaba la primera viva ocupando la hora, porque el
 *    bot preguntaba por las citas del paciente y la agenda contestaba que no tenía ninguna.
 *  - CANCELAR era imposible: "le aviso al equipo" y la hora seguía tomada.
 *  - Y lo peor estaba en `ocupadasDeCitas`: las citas que agendaba el BOT se guardaban sin
 *    `professional_id` (solo en `meta`), y lo ocupado se calculaba con las que lo tenían. Para
 *    el bot ninguna hora agendada por WhatsApp quedaba ocupada: le podía dar la misma hora a
 *    todos los que la pidieran.
 *
 * Todo lo que acá se escribe pasa por `withTenant` (RLS), y lo que reserva o mueve una hora lo
 * hace con un candado POR PROFESIONAL y el chequeo de choque en la MISMA transacción: dos
 * clientes que piden la misma hora al mismo tiempo no pueden quedarse los dos con ella.
 */

export type BloqueDeTrabajo = { day: number; start: string; end: string };

/** Nombres de día que pueden venir guardados, en inglés corto (Convi) o en castellano. */
const DIA_A_NUMERO: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
  domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6,
};

/** 0-6 desde un número, "3", "mon", "monday", "lunes" o "miércoles". `null` si no se entiende. */
function numeroDeDia(crudo: unknown): number | null {
  if (typeof crudo === "number") return Number.isInteger(crudo) && crudo >= 0 && crudo <= 6 ? crudo : null;
  if (typeof crudo !== "string") return null;
  const k = crudo.trim().toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");
  if (/^[0-6]$/.test(k)) return Number(k);
  return DIA_A_NUMERO[k] ?? DIA_A_NUMERO[k.slice(0, 3)] ?? null;
}

/**
 * El horario semanal de un profesional, como lo entiende el motor: `day` NÚMERO 0-6 (0 = domingo).
 *
 * Convi guardaba `day: "mon"` (la clave del horario del LOCAL, que sí usa nombres) y el motor
 * compara `b.day === númeroDelDía`: el profesional que Convi cargaba quedaba sin NINGUNA hora
 * ofrecible, con el checklist en verde. Esto lo lee como venga —y descarta lo que no se
 * entiende en vez de inventar— para que los profesionales ya guardados así vuelvan a atender
 * sin tocar la base.
 */
export function bloquesDeTrabajo(wh: unknown): BloqueDeTrabajo[] {
  if (!Array.isArray(wh)) return [];
  const hora = (v: unknown) => (typeof v === "string" && /^\d{1,2}:\d{2}$/.test(v.trim()) ? v.trim().padStart(5, "0") : null);
  const out: BloqueDeTrabajo[] = [];
  for (const b of wh as Array<Record<string, unknown>>) {
    if (!b || typeof b !== "object") continue;
    const day = numeroDeDia(b.day);
    const start = hora(b.start);
    const end = hora(b.end);
    if (day == null || day < 0 || day > 6 || !start || !end || start >= end) continue;
    out.push({ day, start, end });
  }
  return out;
}

/**
 * Los profesionales que ATIENDEN a clientes: todos menos el "Recurso de ejemplo".
 *
 * El paquete del rubro siembra un recurso de ejemplo (lunes a viernes de 9 a 18) para que la
 * agenda se vea viva al instalar. Ese recurso no es una persona: el bot ofrecía sus horas a
 * clientes reales y les reservaba con "Recurso de ejemplo", a un horario que el negocio nunca
 * declaró. Queda fuera de la agenda que ve el cliente; si el dueño lo edita (le cambia el nombre
 * o el horario), deja de ser de ejemplo y vuelve a contar.
 */
export function profesionalesQueAtienden<T extends { meta?: unknown }>(pros: T[]): T[] {
  return pros.filter((p) => (p.meta as { isExample?: unknown } | null | undefined)?.isExample !== true);
}

/** El profesional de una cita: la columna, o lo que el bot guardó en `meta` antes del arreglo. */
export function profesionalDeCita(a: { professionalId?: string | null; meta?: unknown }): string | null {
  const m = (a.meta as Record<string, unknown> | null | undefined) ?? {};
  const id = a.professionalId ?? (typeof m.professionalExternalId === "string" ? m.professionalExternalId : null);
  return id && id.length ? id : null;
}

/** Las horas ocupadas que ve el motor, con el profesional leído de donde esté. */
export function ocupadasDeCitas(
  citas: { professionalId?: string | null; meta?: unknown; startsAt: Date; endsAt: Date }[],
): { professionalId: string; start: string; end: string }[] {
  const out: { professionalId: string; start: string; end: string }[] = [];
  for (const a of citas) {
    const professionalId = profesionalDeCita(a);
    if (!professionalId) continue;
    out.push({ professionalId, start: a.startsAt.toISOString(), end: a.endsAt.toISOString() });
  }
  return out;
}

/** Estados que ocupan la hora. Una cita movida (RESCHEDULED) o cancelada ya no la ocupa. */
export const ESTADOS_QUE_OCUPAN = ["PENDING", "CONFIRMED"] as const;

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/**
 * ¿Choca [inicio, fin) con otra cita viva del MISMO profesional? Toma el candado del profesional
 * ANTES de mirar: quien llama tiene que escribir dentro de la misma transacción, así nadie se
 * cuela entre la consulta y la escritura.
 */
export async function chocaConOtraCita(
  tx: Tx,
  q: { organizationId: string; professionalId: string; inicio: Date; fin: Date; excluirId?: string | null },
): Promise<boolean> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${q.organizationId}), hashtext(${`agenda:${q.professionalId}`}))`;
  const org = await tx.organization.findUnique({ where: { id: q.organizationId }, select: { settings: true } });
  const bufferMin = Number(((org?.settings as Record<string, any> | null)?.agenda ?? {}).bufferMin ?? 0) || 0;
  const desde = new Date(q.inicio.getTime() - bufferMin * 60000);
  const hasta = new Date(q.fin.getTime() + bufferMin * 60000);
  const filas = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM appointments
    WHERE organization_id = ${q.organizationId}
      AND status NOT IN ('CANCELLED', 'NO_SHOW', 'RESCHEDULED')
      AND COALESCE(professional_id, meta->>'professionalExternalId') = ${q.professionalId}
      AND id <> ${q.excluirId ?? ""}
      AND starts_at < ${hasta} AND ends_at > ${desde}
    LIMIT 1`;
  return filas.length > 0;
}

/** El error que el bot reconoce como "esa hora ya la tomó otra persona" (ver tools.ts). */
export const HORA_TOMADA = "slot_taken: esa hora la acaba de tomar otra persona";

const digitos = (s: string | null | undefined) => (s ?? "").replace(/\D/g, "");

type FilaCita = {
  id: string;
  externalId: string | null;
  clinicId: string | null;
  professionalId: string | null;
  status: string;
  startsAt: Date;
  endsAt: Date;
  meta: unknown;
  contact?: { firstName: string | null; lastName: string | null; phone: string | null } | null;
};

function aCita(a: FilaCita): SchedAppointment {
  const m = (a.meta as Record<string, any> | null) ?? {};
  return {
    id: a.externalId ?? a.id,
    clinicId: a.clinicId ?? "",
    professionalId: profesionalDeCita(a) ?? "",
    professionalName: typeof m.professionalName === "string" ? m.professionalName : undefined,
    serviceId: typeof m.serviceExternalId === "string" ? m.serviceExternalId : undefined,
    serviceName: typeof m.serviceName === "string" ? m.serviceName : undefined,
    patient: { firstName: a.contact?.firstName ?? "Paciente", lastName: a.contact?.lastName ?? undefined, phone: a.contact?.phone ?? "" },
    start: a.startsAt.toISOString(),
    end: a.endsAt.toISOString(),
    status: String(a.status).toLowerCase() as SchedAppointment["status"],
  };
}

/**
 * La agenda nativa completa: calcula y reserva con el motor (`NativeSchedulingProvider`) y todo
 * lo demás lo resuelve contra la base. Se arma por turno con el org del tenant.
 */
export class AgendaNativa implements SchedulingProvider {
  readonly kind = "native";
  constructor(
    private readonly motor: NativeSchedulingProvider,
    private readonly organizationId: string,
  ) {}

  getClinics() { return this.motor.getClinics(); }
  getProfessionals(clinicId?: string) { return this.motor.getProfessionals(clinicId); }
  getServices() { return this.motor.getServices(); }
  getProfessionalServices() { return this.motor.getProfessionalServices(); }
  getAvailableSlots(q: Parameters<SchedulingProvider["getAvailableSlots"]>[0]) { return this.motor.getAvailableSlots(q); }
  /** Valida contra lo cargado y contra Google; la reserva DEFINITIVA la hace `recordAppointment`. */
  createAppointment(input: CreateAppointmentInput) { return this.motor.createAppointment(input); }
  createOrUpdatePatient(p: Parameters<SchedulingProvider["createOrUpdatePatient"]>[0]) { return this.motor.createOrUpdatePatient(p); }

  private buscar(tx: Tx, id: string) {
    return tx.appointment.findFirst({
      where: { OR: [{ externalId: id }, { id }] },
      include: { contact: { select: { firstName: true, lastName: true, phone: true } } },
    }) as Promise<FilaCita | null>;
  }

  async getAppointment(id: string): Promise<SchedAppointment | null> {
    const fila = await withTenant(this.organizationId, (tx) => this.buscar(tx, id));
    return fila ? aCita(fila) : null;
  }

  /** Las citas VIVAS del paciente (por su número), de la más próxima a la más lejana. */
  async getPatientAppointments(phone: string): Promise<SchedAppointment[]> {
    const tel = digitos(phone);
    if (tel.length < 7) return [];
    const filas = await withTenant(this.organizationId, async (tx) => {
      const contactos = await tx.contact.findMany({ where: { phone: { contains: tel.slice(-8) } }, select: { id: true, phone: true } });
      const ids = contactos.filter((c) => digitos(c.phone).endsWith(tel.slice(-9))).map((c) => c.id);
      if (!ids.length) return [];
      return tx.appointment.findMany({
        where: { contactId: { in: ids }, status: { in: [...ESTADOS_QUE_OCUPAN] } },
        orderBy: { startsAt: "asc" },
        take: 20,
        include: { contact: { select: { firstName: true, lastName: true, phone: true } } },
      }) as Promise<FilaCita[]>;
    });
    return filas.map(aCita);
  }

  /** Mueve la cita (reagendar) con el mismo candado y chequeo de choque que una reserva nueva. */
  async updateAppointment(id: string, cambios: Partial<CreateAppointmentInput>): Promise<SchedAppointment> {
    const fila = await withTenant(this.organizationId, async (tx) => {
      const cita = await this.buscar(tx, id);
      if (!cita) throw new Error("No encontré esa cita en la agenda");
      const inicio = cambios.start ? new Date(cambios.start) : cita.startsAt;
      const fin = cambios.end ? new Date(cambios.end) : new Date(inicio.getTime() + (cita.endsAt.getTime() - cita.startsAt.getTime()));
      const prof = cambios.professionalId ?? profesionalDeCita(cita);
      if (prof && (await chocaConOtraCita(tx, { organizationId: this.organizationId, professionalId: prof, inicio, fin, excluirId: cita.id }))) {
        throw new Error(HORA_TOMADA);
      }
      return tx.appointment.update({
        where: { id: cita.id },
        data: { startsAt: inicio, endsAt: fin, ...(prof ? { professionalId: prof } : {}) },
        include: { contact: { select: { firstName: true, lastName: true, phone: true } } },
      }) as Promise<FilaCita>;
    });
    const { enqueueCalendarSync } = await import("./google-calendar.js");
    await enqueueCalendarSync(this.organizationId, fila.id, "upsert");
    return aCita(fila);
  }

  /** Libera la hora: la cita queda CANCELADA (con su motivo) y deja de ocupar el bloque. */
  async cancelAppointment(id: string, reason?: string): Promise<SchedAppointment> {
    const fila = await withTenant(this.organizationId, async (tx) => {
      const cita = await this.buscar(tx, id);
      if (!cita) throw new Error("No encontré esa cita en la agenda");
      const meta = { ...((cita.meta as Record<string, unknown> | null) ?? {}), cancelReason: reason ?? "patient_cancel", cancelledAt: new Date().toISOString() };
      return tx.appointment.update({
        where: { id: cita.id },
        data: { status: "CANCELLED", meta: meta as object },
        include: { contact: { select: { firstName: true, lastName: true, phone: true } } },
      }) as Promise<FilaCita>;
    });
    const { enqueueCalendarSync } = await import("./google-calendar.js");
    await enqueueCalendarSync(this.organizationId, fila.id, "cancel");
    // Los recordatorios de una hora cancelada no pueden salir: el cliente recibiría "te
    // esperamos mañana" de una cita que ya no existe.
    const { cancelAppointmentReminders } = await import("./workflow-runtime.js");
    await cancelAppointmentReminders(this.organizationId, fila.externalId ?? fila.id).catch(() => undefined);
    return aCita(fila);
  }

  async confirmAppointment(id: string): Promise<SchedAppointment> {
    const fila = await withTenant(this.organizationId, async (tx) => {
      const cita = await this.buscar(tx, id);
      if (!cita) throw new Error("No encontré esa cita en la agenda");
      if (cita.status === "CONFIRMED") return cita;
      return tx.appointment.update({
        where: { id: cita.id },
        data: { status: "CONFIRMED" },
        include: { contact: { select: { firstName: true, lastName: true, phone: true } } },
      }) as Promise<FilaCita>;
    });
    return aCita(fila);
  }

  async markAttendance(id: string): Promise<void> {
    await withTenant(this.organizationId, async (tx) => {
      const cita = await this.buscar(tx, id);
      if (cita) await tx.appointment.update({ where: { id: cita.id }, data: { status: "COMPLETED" } });
    });
  }

  async markNoShow(id: string): Promise<void> {
    await withTenant(this.organizationId, async (tx) => {
      const cita = await this.buscar(tx, id);
      if (cita) await tx.appointment.update({ where: { id: cita.id }, data: { status: "NO_SHOW" } });
    });
  }
}
