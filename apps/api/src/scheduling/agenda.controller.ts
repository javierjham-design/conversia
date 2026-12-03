import { BadRequestException, Body, ConflictException, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { z } from "zod";
import type { SchedAppointment, SchedulingProvider } from "@conversia/types";
import { ClarivaSchedulingProvider, DentalinkSchedulingProvider, ZONA_POR_DEFECTO, computeNativeSlots, inicioDelDiaEnZona } from "@conversia/scheduling";
import { PrismaService } from "../prisma.service";
import { QueueService } from "../queues";
import { decryptSecret } from "../common/crypto";
import { requireContext } from "../tenancy/context";
import { requirePermission } from "../tenancy/permissions";
import { enqueueCalendarMirror, mirrorActionForStatus } from "./calendar-mirror";
import { GoogleBusyService } from "./google-busy.service";

const STATUS_MAP: Record<string, string> = { pending: "PENDING", confirmed: "CONFIRMED", cancelled: "CANCELLED", rescheduled: "RESCHEDULED", completed: "COMPLETED", no_show: "NO_SHOW" };

const workBlock = z.object({
  day: z.number().int().min(0).max(6),
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
});
const workingHours = z.array(workBlock).max(60);

function slug(s: string): string {
  return (s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "svc") + "-" + Math.random().toString(36).slice(2, 6);
}

/**
 * AGENDA NATIVA de TuBot — gestión: config (granularidad/buffer/anticipación), personas
 * (con horarios), servicios y citas. Todo por-tenant (RLS). La disponibilidad la calcula
 * el proveedor nativo (worker) con estos datos. Coexiste con Cláriva/Dentalink: `status`
 * dice qué proveedor está activo para que la UI muestre solo lo que corresponde.
 */
@Controller("agenda")
export class AgendaController {
  constructor(
    private prisma: PrismaService,
    private queues: QueueService,
    private googleBusy: GoogleBusyService,
  ) {}

  /** Qué proveedor de agenda está activo (nativo por defecto; externo si hay conexión). */
  @Get("status")
  async status() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const conn = await tx.schedulingConnection.findFirst({ where: { status: "active" } });
      const provider = conn?.provider ?? "NATIVE";
      const isNative = !conn || provider === "MOCK" || provider === "NATIVE";
      return { provider: isNative ? "NATIVE" : provider, external: !isNative, connectionId: conn?.id ?? null };
    });
  }

  /**
   * Recursos AGENDABLES del proveedor activo (profesionales de Cláriva/Dentalink en vivo,
   * o recursos nativos). Se usa para elegir, por AGENTE, con quién puede agendar
   * (p.ej. campaña de implantes = solo algunos). Devuelve ids que luego el bot respeta.
   */
  @Get("resources")
  async resources() {
    const ctx = requireContext();
    const provider = await this.externalProvider(ctx.organizationId);
    if (provider) {
      try {
        const pros = await provider.getProfessionals();
        return { source: provider.kind, resources: pros.map((p) => ({ id: p.id, name: p.name, specialty: p.specialty ?? null })) };
      } catch {
        // cae a nativo
      }
    }
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const pros = await tx.professional.findMany({ where: { active: true }, orderBy: { name: "asc" } });
      return { source: "native", resources: pros.map((p) => ({ id: p.id, name: p.name, specialty: p.specialty ?? null })) };
    });
  }

  /**
   * Disponibilidad (huecos LIBRES) por profesional/recurso en un rango, para PINTARLA en
   * el calendario. Cláriva/Dentalink → en vivo del proveedor (reflejo). Nativo → se calcula
   * con los horarios de cada recurso (motor computeNativeSlots) menos las citas ocupadas.
   */
  @Get("availability")
  async availability(@Query("from") from?: string, @Query("to") to?: string) {
    const ctx = requireContext();
    const gte = from ? new Date(from) : new Date();
    const lte = to ? new Date(to) : new Date(Date.now() + 8 * 24 * 3600 * 1000);

    const provider = await this.externalProvider(ctx.organizationId);
    if (provider) {
      // Cláriva/Dentalink esperan el rango como FECHA (YYYY-MM-DD), no timestamp ISO;
      // con timestamp devuelven vacío. La disponibilidad se pide POR profesional y se agrega.
      const range = { from: gte.toISOString().slice(0, 10), to: lte.toISOString().slice(0, 10) };
      try {
        const list = await provider.getProfessionals().catch(() => [] as Awaited<ReturnType<typeof provider.getProfessionals>>);
        let slots: Array<{ professionalId: string; start: string; end: string }> = [];
        if (list.length) {
          const perPro = await Promise.all(
            list.map((p) => provider.getAvailableSlots({ ...range, professionalId: p.id }).then((r) => r ?? []).catch(() => [])),
          );
          slots = perPro.flat().map((s) => ({ professionalId: s.professionalId, start: s.start, end: s.end }));
        }
        if (!slots.length) {
          const agg = await provider.getAvailableSlots(range).then((r) => r ?? []).catch(() => []);
          slots = agg.map((s) => ({ professionalId: s.professionalId, start: s.start, end: s.end }));
        }
        return { source: provider.kind, slots };
      } catch {
        return { source: provider.kind, slots: [] };
      }
    }

    // Nativo: computa por recurso con su horario y duración.
    const datos = await this.prisma.withTenant(ctx.organizationId, async (tx) => ({
      org: await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true, timezone: true } }),
      pros: await tx.professional.findMany({ where: { active: true } }),
      appts: await tx.appointment.findMany({ where: { startsAt: { gte, lte }, status: { notIn: ["CANCELLED", "NO_SHOW"] } }, select: { professionalId: true, startsAt: true, endsAt: true } }),
    }));
    const cfg = ((datos.org?.settings as Record<string, unknown> | null)?.agenda ?? {}) as { slotStepMin?: number; bufferMin?: number; minAdvanceMin?: number };
    const fromDate = gte.toISOString().slice(0, 10);
    const toDate = lte.toISOString().slice(0, 10);
    // Etapa 2 — el panel resta las MISMAS horas ocupadas de Google que resta el bot. Si no,
    // el dueño vería libre una hora que el bot ya no ofrece.
    const externalBusy = await this.googleBusy.forOrg(ctx.organizationId, datos.org?.timezone ?? "America/Santiago").catch(() => undefined);
    const slots: Array<{ professionalId: string; start: string; end: string }> = [];
    for (const p of datos.pros) {
      const m = (p.meta as any) ?? {};
      const workBlocks = Array.isArray(m.workingHours) ? m.workingHours : [];
      if (!workBlocks.length) continue;
      const durationMin = typeof m.durationMin === "number" ? m.durationMin : cfg.slotStepMin ?? 30;
      const externas = externalBusy ? await externalBusy({ professionalId: p.id, from: fromDate, to: toDate }) : [];
      const free = computeNativeSlots({
        fromDate,
        toDate,
        workBlocks,
        busy: [
          ...datos.appts.filter((a) => a.professionalId === p.id).map((a) => ({ start: a.startsAt.toISOString(), end: a.endsAt.toISOString() })),
          ...externas,
        ],
        durationMin,
        slotStepMin: cfg.slotStepMin,
        bufferMin: cfg.bufferMin,
        minAdvanceMin: cfg.minAdvanceMin,
        // MISMA zona que usa el bot: si el panel armara las horas con otro offset, el dueño
        // vería libre una hora que el bot no ofrece (o al revés).
        timeZone: datos.org?.timezone || ZONA_POR_DEFECTO,
        maxSlots: 500,
      });
      for (const s of free) slots.push({ professionalId: p.id, start: s.start, end: s.end });
    }
    return { source: "native", slots, googleBusy: Boolean(externalBusy) };
  }

  /**
   * ETAPA 4 — horas OCUPADAS en Google, para pintarlas en gris en la agenda.
   *
   * Sin esto el dueño ve un hueco vacío donde el bot no ofrece nada y concluye que la
   * agenda está rota. Mostrar el bloque explica por qué esa hora no se ofrece.
   *
   * **Nunca devuelve el título del evento**, solo el intervalo: lo que el dueño tenga
   * anotado en su calendario personal es suyo, y el panel lo pueden ver otros usuarios de
   * la cuenta (recepción, por ejemplo).
   */
  @Get("google-busy")
  async googleBusyBlocks(@Query("from") from?: string, @Query("to") to?: string) {
    const ctx = requireContext();
    const gte = from ? new Date(from) : new Date();
    const lte = to ? new Date(to) : new Date(Date.now() + 8 * 24 * 3600 * 1000);
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { timezone: true } });
    const externalBusy = await this.googleBusy.forOrg(ctx.organizationId, org?.timezone ?? "America/Santiago").catch(() => undefined);
    if (!externalBusy) return { busy: [] as Array<{ professionalId: string; start: string; end: string }> };

    const pros = await this.prisma.withTenant(ctx.organizationId, (tx) => tx.professional.findMany({ where: { active: true }, select: { id: true } }));
    const fromDate = gte.toISOString().slice(0, 10);
    const toDate = lte.toISOString().slice(0, 10);
    const busy: Array<{ professionalId: string; start: string; end: string }> = [];
    for (const p of pros) {
      const suyas = await externalBusy({ professionalId: p.id, from: fromDate, to: toDate });
      for (const b of suyas) busy.push({ professionalId: p.id, start: b.start, end: b.end });
    }
    return { busy };
  }

  // ------------------------------ Config ------------------------------
  @Get("config")
  async getConfig() {
    const ctx = requireContext();
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } });
    const a = ((org?.settings as Record<string, unknown> | null)?.agenda ?? {}) as Record<string, number>;
    return { slotStepMin: a.slotStepMin ?? 30, bufferMin: a.bufferMin ?? 0, minAdvanceMin: a.minAdvanceMin ?? 60 };
  }

  @Put("config")
  async saveConfig(@Body() body: unknown) {
    const ctx = requirePermission("settings:write");
    const parsed = z
      .object({ slotStepMin: z.number().int().min(5).max(240), bufferMin: z.number().int().min(0).max(240), minAdvanceMin: z.number().int().min(0).max(20160) })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException("Config de agenda inválida (bloque mínimo 5 min)");
    const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { settings: true } });
    const prev = (org?.settings as Record<string, unknown> | null) ?? {};
    await this.prisma.admin.organization.update({ where: { id: ctx.organizationId }, data: { settings: { ...prev, agenda: parsed.data } as object } });
    return { ok: true };
  }

  // --------------------------- Recursos de agenda (persona o servicio) ---------------------------
  @Get("professionals")
  async listProfessionals() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const pros = await tx.professional.findMany({ where: { active: true }, orderBy: { name: "asc" } });
      return pros.map((p) => {
        const m = (p.meta as any) ?? {};
        return {
          id: p.id,
          name: p.name,
          specialty: p.specialty,
          type: m.type === "servicio" ? "servicio" : "persona",
          durationMin: typeof m.durationMin === "number" ? m.durationMin : null,
          workingHours: Array.isArray(m.workingHours) ? m.workingHours : [],
        };
      });
    });
  }

  @Post("professionals")
  async createProfessional(@Body() body: unknown) {
    const ctx = requirePermission("settings:write");
    const p = z.object({ name: z.string().min(1).max(120), specialty: z.string().max(120).optional(), type: z.enum(["persona", "servicio"]).optional(), durationMin: z.number().int().min(5).max(1440).optional(), workingHours: workingHours.optional() }).safeParse(body);
    if (!p.success) throw new BadRequestException("Datos de recurso inválidos");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const nuevo = await tx.professional.create({ data: { organizationId: ctx.organizationId, name: p.data.name, specialty: p.data.specialty ?? null, active: true, meta: { workingHours: p.data.workingHours ?? [], type: p.data.type ?? "persona", ...(p.data.durationMin ? { durationMin: p.data.durationMin } : {}) } } });
      // El "Recurso de ejemplo" del paquete del rubro se retira apenas hay uno de verdad.
      await tx.professional.updateMany({ where: { active: true, id: { not: nuevo.id }, meta: { path: ["isExample"], equals: true } }, data: { active: false } });
      return nuevo;
    });
  }

  @Put("professionals/:id")
  async updateProfessional(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requirePermission("settings:write");
    const p = z.object({ name: z.string().min(1).max(120).optional(), specialty: z.string().max(120).nullable().optional(), type: z.enum(["persona", "servicio"]).optional(), durationMin: z.number().int().min(5).max(1440).nullable().optional(), workingHours: workingHours.optional(), active: z.boolean().optional() }).safeParse(body);
    if (!p.success) throw new BadRequestException("Datos inválidos");
    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const cur = await tx.professional.findFirst({ where: { id } });
      if (!cur) throw new NotFoundException("Recurso no encontrado");
      const meta: Record<string, unknown> = { ...((cur.meta as object) ?? {}) };
      // Editarlo es adoptarlo: deja de ser "de ejemplo" y vuelve a contar en la agenda del cliente.
      delete meta.isExample;
      if (p.data.workingHours) meta.workingHours = p.data.workingHours;
      if (p.data.type) meta.type = p.data.type;
      if (p.data.durationMin !== undefined) { if (p.data.durationMin === null) delete meta.durationMin; else meta.durationMin = p.data.durationMin; }
      await tx.professional.update({
        where: { id },
        data: {
          ...(p.data.name ? { name: p.data.name } : {}),
          ...(p.data.specialty !== undefined ? { specialty: p.data.specialty } : {}),
          ...(p.data.active !== undefined ? { active: p.data.active } : {}),
          meta: meta as object,
        },
      });
      return { ok: true };
    });
  }

  @Delete("professionals/:id")
  async removeProfessional(@Param("id") id: string) {
    const ctx = requirePermission("settings:write");
    return this.prisma.withTenant(ctx.organizationId, (tx) => tx.professional.update({ where: { id }, data: { active: false } }).then(() => ({ ok: true })));
  }

  // ------------------------------ Servicios ------------------------------
  @Get("services")
  async listServices() {
    const ctx = requireContext();
    return this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.service.findMany({ where: { active: true }, orderBy: { name: "asc" } }).then((rows) =>
        rows.map((s) => ({ id: s.id, code: s.code, name: s.name, durationMin: s.durationMin, price: s.price ? Number(s.price) : null, currency: s.currency })),
      ),
    );
  }

  @Post("services")
  async createService(@Body() body: unknown) {
    const ctx = requirePermission("settings:write");
    const p = z.object({ name: z.string().min(1).max(120), durationMin: z.number().int().min(5).max(1440), price: z.number().nonnegative().optional() }).safeParse(body);
    if (!p.success) throw new BadRequestException("Datos de servicio inválidos");
    return this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.service.create({ data: { organizationId: ctx.organizationId, code: slug(p.data.name), name: p.data.name, durationMin: p.data.durationMin, price: p.data.price ?? null, active: true } }),
    );
  }

  @Put("services/:id")
  async updateService(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requirePermission("settings:write");
    const p = z.object({ name: z.string().min(1).max(120).optional(), durationMin: z.number().int().min(5).max(1440).optional(), price: z.number().nonnegative().nullable().optional() }).safeParse(body);
    if (!p.success) throw new BadRequestException("Datos inválidos");
    return this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.service.update({ where: { id }, data: { ...(p.data.name ? { name: p.data.name } : {}), ...(p.data.durationMin ? { durationMin: p.data.durationMin } : {}), ...(p.data.price !== undefined ? { price: p.data.price } : {}) } }).then(() => ({ ok: true })),
    );
  }

  @Delete("services/:id")
  async removeService(@Param("id") id: string) {
    const ctx = requirePermission("settings:write");
    return this.prisma.withTenant(ctx.organizationId, (tx) => tx.service.update({ where: { id }, data: { active: false } }).then(() => ({ ok: true })));
  }

  /** Construye el proveedor externo (Cláriva/Dentalink) con credenciales descifradas, o null si no hay conexión activa. */
  private async externalProvider(orgId: string): Promise<SchedulingProvider | null> {
    return this.prisma.withTenant(orgId, async (tx) => {
      const conn = await tx.schedulingConnection.findFirst({ where: { status: "active", provider: { in: ["CLARIVA", "DENTALINK"] } } });
      if (!conn) return null;
      const cred = conn.credentialId ? await tx.integrationCredential.findUnique({ where: { id: conn.credentialId } }) : null;
      const apiKey = cred ? decryptSecret(cred.ciphertext) : "";
      const baseUrl = (conn.config as Record<string, unknown> | null)?.baseUrl as string | undefined;
      if (!baseUrl || !apiKey) return null;
      if (conn.provider === "CLARIVA") return new ClarivaSchedulingProvider({ baseUrl, apiKey });
      if (conn.provider === "DENTALINK") return new DentalinkSchedulingProvider({ baseUrl, token: apiKey });
      return null;
    });
  }

  private mapSched(a: SchedAppointment) {
    const name = [a.patient?.firstName, a.patient?.lastName].filter(Boolean).join(" ") || a.patient?.phone || "Sin nombre";
    return {
      id: a.id,
      professionalId: a.professionalId ?? null,
      professionalName: a.professionalName ?? null,
      serviceId: a.serviceId ?? null,
      serviceName: a.serviceName ?? null,
      status: STATUS_MAP[a.status] ?? String(a.status).toUpperCase(),
      startsAt: new Date(a.start).toISOString(),
      endsAt: new Date(a.end).toISOString(),
      notes: a.notes ?? null,
      contact: { name, phone: a.patient?.phone ?? null },
    };
  }

  // ------------------------------ Citas ------------------------------
  // Si hay Cláriva/Dentalink conectado, trae la agenda REAL en vivo del proveedor
  // (fuente de verdad, sin desfase). Si el proveedor no expone listado o falla,
  // cae a la proyección local (alimentada por webhooks) para no quedar en blanco.
  @Get("appointments")
  async listAppointments(@Query("from") from?: string, @Query("to") to?: string) {
    const ctx = requireContext();
    // N2 — por defecto el rango parte en el INICIO del día local del negocio (no "hace 24 h"),
    // para que las citas de hoy sigan visibles aunque ya haya pasado su hora. "Medianoche"
    // la decide la ZONA de la cuenta: con un offset fijo, de septiembre a abril el día del
    // panel empezaba una hora tarde y la primera cita de la mañana se escondía.
    const org0 = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { timezone: true } });
    const gte = from ? new Date(from) : inicioDelDiaEnZona(org0?.timezone || ZONA_POR_DEFECTO);
    const lte = to ? new Date(to) : new Date(gte.getTime() + 30 * 24 * 3600 * 1000);

    const provider = await this.externalProvider(ctx.organizationId);
    if (provider && typeof provider.listAppointments === "function") {
      try {
        const live = await provider.listAppointments({ from: gte.toISOString(), to: lte.toISOString() });
        return { source: provider.kind, live: true, appointments: (live ?? []).map((a) => this.mapSched(a)).sort((x, y) => x.startsAt.localeCompare(y.startsAt)) };
      } catch {
        // sigue con la proyección local
      }
    }

    return this.prisma.withTenant(ctx.organizationId, async (tx) => {
      const appts = await tx.appointment.findMany({
        where: { startsAt: { gte, lte } },
        orderBy: { startsAt: "asc" },
        include: { contact: { select: { firstName: true, lastName: true, phone: true } } },
        take: 500,
      });
      const meta = (a: (typeof appts)[number]) => (a.meta as Record<string, unknown> | null) ?? {};
      // N1 — resuelve los nombres de profesional/servicio por id (en lote), con fallback a meta.
      // Antes quedaban en null porque createAppointment no siempre escribe meta.
      const proIds = [...new Set(appts.map((a) => a.professionalId).filter(Boolean))] as string[];
      const svcIds = [...new Set(appts.map((a) => a.serviceId).filter(Boolean))] as string[];
      const [proRows, svcRows] = await Promise.all([
        proIds.length ? tx.professional.findMany({ where: { id: { in: proIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
        svcIds.length ? tx.service.findMany({ where: { id: { in: svcIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
      ]);
      const proName = new Map(proRows.map((p) => [p.id, p.name]));
      const svcName = new Map(svcRows.map((s) => [s.id, s.name]));
      return {
        source: provider?.kind ?? "native",
        live: false,
        appointments: appts.map((a) => ({
          id: a.id,
          professionalId: a.professionalId,
          professionalName: (a.professionalId ? proName.get(a.professionalId) : undefined) ?? (meta(a).professionalName as string | undefined) ?? null,
          serviceId: a.serviceId ?? null,
          serviceName: (a.serviceId ? svcName.get(a.serviceId) : undefined) ?? (meta(a).serviceName as string | undefined) ?? null,
          status: a.status,
          startsAt: a.startsAt.toISOString(),
          endsAt: a.endsAt.toISOString(),
          notes: a.notes,
          contact: { name: [a.contact?.firstName, a.contact?.lastName].filter(Boolean).join(" ") || a.contact?.phone || "Sin nombre", phone: a.contact?.phone ?? null },
          // Etapa 3 — si el evento se borró en Google, la cita NO se cancela: queda marcada
          // para que una persona decida. El panel muestra el aviso y las dos acciones.
          googleChange: (meta(a).googleChange as { tipo?: string; cuando?: string } | null) ?? null,
          enGoogle: Boolean(meta(a).googleEventId),
        })),
      };
    });
  }

  @Post("appointments")
  async createAppointment(@Body() body: unknown) {
    const ctx = requireContext();
    const p = z
      .object({ contactId: z.string().min(1), professionalId: z.string().optional(), serviceId: z.string().optional(), startsAt: z.string(), endsAt: z.string(), notes: z.string().max(1000).optional() })
      .safeParse(body);
    if (!p.success) throw new BadRequestException("Datos de cita inválidos");

    // Etapa 2 — antes de guardar, mirar Google DE NUEVO y sin caché. El dueño pudo ocupar esa
    // hora desde su teléfono mientras tenía esta pantalla abierta. Solo bloquea si la hora
    // está tomada de verdad: si Google falla, `externalBusy` devuelve vacío y se agenda igual
    // (perder una hora ocupada es molesto; no poder agendar es peor).
    if (p.data.professionalId) {
      const org = await this.prisma.admin.organization.findUnique({ where: { id: ctx.organizationId }, select: { timezone: true } });
      const externalBusy = await this.googleBusy.forOrg(ctx.organizationId, org?.timezone ?? "America/Santiago").catch(() => undefined);
      if (externalBusy) {
        const s = new Date(p.data.startsAt).getTime();
        const e = new Date(p.data.endsAt).getTime();
        const ocupadas = await externalBusy({ professionalId: p.data.professionalId, from: p.data.startsAt.slice(0, 10), to: p.data.endsAt.slice(0, 10), noCache: true });
        if (ocupadas.some((b) => s < new Date(b.end).getTime() && e > new Date(b.start).getTime())) {
          throw new ConflictException("Esa hora ya está ocupada en Google Calendar. Elige otra.");
        }
      }
    }

    const appt = await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      // N1 — guarda los nombres en meta al crear (ficha del cliente y otros consumidores de meta).
      const [pro, svc] = await Promise.all([
        p.data.professionalId ? tx.professional.findUnique({ where: { id: p.data.professionalId }, select: { name: true } }) : Promise.resolve(null),
        p.data.serviceId ? tx.service.findUnique({ where: { id: p.data.serviceId }, select: { name: true } }) : Promise.resolve(null),
      ]);
      const meta: Record<string, string> = {};
      if (pro?.name) meta.professionalName = pro.name;
      if (svc?.name) meta.serviceName = svc.name;
      return tx.appointment.create({
        data: {
          organizationId: ctx.organizationId,
          contactId: p.data.contactId,
          professionalId: p.data.professionalId ?? null,
          serviceId: p.data.serviceId ?? null,
          provider: "MOCK",
          status: "CONFIRMED",
          startsAt: new Date(p.data.startsAt),
          endsAt: new Date(p.data.endsAt),
          notes: p.data.notes ?? null,
          ...(Object.keys(meta).length ? { meta: meta as object } : {}),
        },
      });
    });
    // Espejo a Google: hasta ahora solo lo encolaba el bot, así que una cita creada desde
    // el panel no aparecía nunca en el calendario del dueño.
    await enqueueCalendarMirror(this.prisma, this.queues, ctx.organizationId, appt.id, "upsert");
    return appt;
  }

  @Patch("appointments/:id")
  async updateAppointment(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requireContext();
    const p = z
      .object({ startsAt: z.string().optional(), endsAt: z.string().optional(), status: z.enum(["PENDING", "CONFIRMED", "CANCELLED", "RESCHEDULED", "COMPLETED", "NO_SHOW"]).optional(), notes: z.string().max(1000).optional() })
      .safeParse(body);
    if (!p.success) throw new BadRequestException("Datos inválidos");
    const updated = await this.prisma.withTenant(ctx.organizationId, (tx) =>
      tx.appointment.update({
        where: { id },
        data: {
          ...(p.data.startsAt ? { startsAt: new Date(p.data.startsAt) } : {}),
          ...(p.data.endsAt ? { endsAt: new Date(p.data.endsAt) } : {}),
          ...(p.data.status ? { status: p.data.status } : {}),
          ...(p.data.notes !== undefined ? { notes: p.data.notes } : {}),
        },
        select: { id: true, status: true },
      }),
    );
    // Mover, cancelar o editar desde el panel también va a Google. La acción sale del estado
    // en que QUEDÓ la cita (no del que vino en el body: puede no traer `status`).
    await enqueueCalendarMirror(this.prisma, this.queues, ctx.organizationId, updated.id, mirrorActionForStatus(updated.status));
    return { ok: true };
  }

  /**
   * ETAPA 3 — resolver una cita marcada "eliminada en Google".
   *
   * Borrar el evento en Google NO cancela la cita: un borrado por error dejaría a un cliente
   * sin su hora y sin aviso. La cita queda marcada y acá el dueño elige qué pasó de verdad:
   * - `cancelar`: sí, se canceló → se cancela en Conversia (y se avisa por los flujos de
   *   siempre, igual que cualquier cancelación desde el panel).
   * - `recrear`: fue un error → se vuelve a crear el evento en Google. El espejo hace PATCH,
   *   recibe 404 porque el evento ya no existe y lo recrea solo.
   */
  @Post("appointments/:id/google-revision")
  async resolverRevisionGoogle(@Param("id") id: string, @Body() body: unknown) {
    const ctx = requireContext();
    const p = z.object({ accion: z.enum(["cancelar", "recrear"]) }).safeParse(body);
    if (!p.success) throw new BadRequestException("Acción inválida (cancelar | recrear)");

    const cita = await this.prisma.withTenant(ctx.organizationId, (tx) => tx.appointment.findUnique({ where: { id }, select: { id: true, meta: true } }));
    if (!cita) throw new NotFoundException("Cita no encontrada");
    const meta = ((cita.meta as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;

    if (p.data.accion === "cancelar") {
      await this.prisma.withTenant(ctx.organizationId, async (tx) => {
        await tx.appointment.update({ where: { id }, data: { status: "CANCELLED", meta: { ...meta, googleChange: null } as object } });
        await tx.auditLog.create({
          data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "appointment.cancel_after_google_delete", entityType: "appointment", entityId: id },
        });
      });
      // El evento ya no está en Google, pero se encola igual: es idempotente (404 = hecho).
      await enqueueCalendarMirror(this.prisma, this.queues, ctx.organizationId, id, "cancel");
      return { ok: true, estado: "cancelada" };
    }

    await this.prisma.withTenant(ctx.organizationId, async (tx) => {
      await tx.appointment.update({ where: { id }, data: { meta: { ...meta, googleChange: null } as object } });
      await tx.auditLog.create({
        data: { organizationId: ctx.organizationId, actorType: "user", actorId: ctx.userId, action: "appointment.recreate_in_google", entityType: "appointment", entityId: id },
      });
    });
    await enqueueCalendarMirror(this.prisma, this.queues, ctx.organizationId, id, "upsert");
    return { ok: true, estado: "recreando" };
  }
}
