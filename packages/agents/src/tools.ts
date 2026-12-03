import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";
import type {
  AIToolSpec,
  SchedAppointment,
  SchedulingProvider,
  ToolContext,
  ToolDefinition,
} from "@conversia/types";

/**
 * Servicios que el runtime (worker/api) inyecta en ToolContext.services.
 * Todos operan YA dentro del contexto del tenant (withTenant) — las tools
 * jamás reciben ni aceptan organizationId desde el modelo.
 */
/** Producto/plato del catálogo, en la forma que el bot necesita para vender. */
export interface CatalogHit {
  name: string;
  sku: string | null;
  price: number | null;
  compareAtPrice: number | null;
  currency: string;
  available: boolean;
  stock: number | null;
  category: string | null;
  description: string | null; // botDescription si existe, si no la del origen
  variants: unknown[];
  productUrl: string | null;
  buyUrl: string | null;
  syncedAt?: string | null; // cuándo se sincronizó por última vez desde la tienda (frescura)
}

export interface ToolServices {
  listServices(): Promise<
    Array<{ code: string; name: string; price: number | null; currency: string; durationMin: number; category: string | null }>
  >;
  getServiceByCode(code: string): Promise<
    { code: string; name: string; price: number | null; currency: string; durationMin: number; description: string | null } | null
  >;
  listProfessionals(serviceCode?: string): Promise<Array<{ id: string; name: string; specialty: string | null }>>;
  scheduling: SchedulingProvider;
  contactInfo(): Promise<{ firstName: string | null; lastName: string | null; phone: string | null }>;
  recordAppointment(appt: SchedAppointment): Promise<void>;
  /** Citas del contacto desde la PROYECCIÓN LOCAL (ya cruzada por el contacto), no vía el
   *  lookup por teléfono del proveedor externo (que falla con teléfonos malformados de Cláriva).
   *  Trae durationMin (end−start) para reagendar conservando la duración original. */
  listContactAppointments(): Promise<
    Array<{ id: string; start: string; end: string; status: string; professionalId: string | null; professionalName: string | null; serviceId: string | null; serviceName: string | null; durationMin: number }>
  >;
  updateLeadStatus(code: string): Promise<void>;
  listLeadStatuses(): Promise<Array<{ code: string; name: string }>>;
  addTag(name: string): Promise<void>;
  searchKnowledge(query: string): Promise<Array<{ title: string; content: string }>>;
  requestHumanHandoff(reason: string): Promise<void>;
  // Acciones adicionales (Fase 3)
  closeConversation(): Promise<void>;
  // Asigna a un EQUIPO/PERSONA (apaga la IA) o, si el destino es otro AGENTE de IA, devuelve
  // { handoffToAgentSlug } para que el runtime haga la transferencia. Lanza si no resuelve a nada.
  assignConversation(
    target: string,
    reason?: string,
  ): Promise<{ assignedTo: string } | { handoffToAgentSlug: string; message: string }>;
  updateContactFields(fields: { firstName?: string; lastName?: string; email?: string; phone?: string }): Promise<{ updated: string[]; error?: string; phone?: string }>;
  triggerWorkflow(workflowName: string): Promise<{ ok: boolean; error?: string }>;
  addInternalNote(note: string): Promise<void>;
  listPlans(): Promise<Array<{ code: string; name: string; priceClp: number; priceUsd: number; priceClpYearly: number | null; priceUsdYearly: number | null; templateMessages: number | null; contactsMonthly: number | null; aiTokensDaily: number | null; trialDays: number; isTrial: boolean }>>;
  // Catálogo comercial real del negocio (tienda o menú). Vender con datos vivos.
  searchCatalog(input: { query: string; category?: string; maxPrice?: number; onlyAvailable?: boolean }): Promise<Array<CatalogHit>>;
  getCatalogItem(idOrSku: string): Promise<CatalogHit | null>;
  // Cobro: genera un LINK DE PAGO (Flow, con la cuenta del propio tenant) por el monto
  // EXACTO acordado con el cliente. Devuelve la URL para enviársela en el mensaje.
  enviarLinkDePago(input: { monto: number; concepto: string }): Promise<{ ok: boolean; url?: string; error?: string }>;
  // Leer una página web (p. ej. el sitio del prospecto) y devolver su texto legible.
  readWebPage(url: string): Promise<{ url: string; title: string | null; text: string } | { error: string }>;
  // Anotar un hecho duradero del cliente en su "ficha" (memoria compartida entre agentes).
  recordContactMemory(input: { category: string; content: string }): Promise<{ saved: boolean; deduped?: boolean }>;
  // Montaje asistido — SOLO para el agente de implementación de TuBot. Actúan sobre
  // el tenant del CLIENTE (previa autorización), acotado a su configuración.
  generateAssistedLink(): Promise<{ url: string }>;
  redeemAssistedCode(code: string): Promise<{ ok: boolean; orgName?: string | null; channelName?: string | null; error?: string }>;
  assistedSetupState(): Promise<{ authorized: boolean; state?: { agents: number; flows: number; services: number; knowledge: number; journeyStep?: number | null; journeyLabel?: string | null } }>;
  // Marca el PASO del viaje de implementación (1-10) — persistido, para no perder dónde va el cliente.
  setSetupStep(step: number, label: string): Promise<{ ok: boolean; step?: number; error?: string }>;
  assistedUpsertAgent(input: { slug: string; name: string; systemPrompt: string; kind?: string }): Promise<{ ok: boolean; agentId?: string; error?: string }>;
  // Administración de agenda (F8) — SOLO modo dueño (tools ownerOnly).
  adminUpsertProfessional(input: { id?: string; name: string; specialty?: string; type?: "persona" | "servicio"; durationMin?: number; active?: boolean }): Promise<{ ok?: boolean; id?: string; error?: string }>;
  adminUpdateProfessionalSchedule(input: { professionalId: string; workingHours: Array<{ day: number; start: string; end: string }> }): Promise<{ ok?: boolean; error?: string }>;
  adminAddProfessionalTimeOff(input: { professionalId: string; from: string; to: string; reason?: string }): Promise<{ ok?: boolean; affected?: number; error?: string }>;
  adminUpdateBusinessHours(input: { businessHours: Record<string, string[]> }): Promise<{ ok?: boolean; error?: string }>;
  adminUpdateServiceConfig(input: { serviceId?: string; code?: string; name?: string; durationMin?: number; price?: number }): Promise<{ ok?: boolean; error?: string }>;
}

function services(ctx: ToolContext): ToolServices {
  return ctx.services as unknown as ToolServices;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition<any, any>>();

  register(def: ToolDefinition<any, any>): void {
    this.tools.set(def.name, def);
  }

  get(name: string): ToolDefinition<any, any> | undefined {
    return this.tools.get(name);
  }

  /** Especificaciones para el modelo, filtradas por las tools habilitadas en la versión del
   *  agente. Las tools `ownerOnly` (F8) solo se exponen si opts.ownerContext es true: así el
   *  cliente final JAMÁS las ve (no-op para agentes que no las tengan en su lista). */
  specsFor(enabled: string[], opts?: { ownerContext?: boolean }): AIToolSpec[] {
    const specs: AIToolSpec[] = [];
    for (const name of enabled) {
      const def = this.tools.get(name);
      if (!def) continue;
      if (def.ownerOnly && !opts?.ownerContext) continue;
      const schema = zodToJsonSchema(def.inputSchema as z.ZodType, { target: "jsonSchema7" }) as Record<string, unknown>;
      delete schema["$schema"];
      specs.push({ name: def.name, description: def.description, inputJsonSchema: schema });
    }
    return specs;
  }

  /**
   * Ejecuta una tool con validación zod server-side. Los errores se devuelven
   * como resultado (is_error) para que el modelo pueda corregir, nunca como
   * excepción que rompa el turno.
   */
  async execute(name: string, rawInput: unknown, ctx: ToolContext): Promise<{ content: string; isError: boolean }> {
    const def = this.tools.get(name);
    if (!def) return { content: `Herramienta desconocida: ${name}`, isError: true };
    // Cerrojo de runtime (F8): una tool de dueño nunca se ejecuta sin ownerContext, aunque
    // el modelo la invoque igual.
    if (def.ownerOnly && !ctx.ownerContext) return { content: "Esta acción solo la puede hacer el dueño del negocio desde su número verificado.", isError: true };
    const parsed = (def.inputSchema as z.ZodType).safeParse(rawInput ?? {});
    if (!parsed.success) {
      return { content: `Entrada inválida: ${parsed.error.issues.map((i) => i.message).join("; ")}`, isError: true };
    }
    try {
      const result = await def.execute(ctx, parsed.data);
      const text = typeof result === "string" ? result : JSON.stringify(result);
      return { content: text.slice(0, 4000), isError: false };
    } catch (err) {
      return { content: `Error al ejecutar ${name}: ${(err as Error).message}`, isError: true };
    }
  }
}

/**
 * DÍA DEL MES que el paciente nombró EXPLÍCITAMENTE en su texto ("lunes 23", "el 23", "23 de
 * noviembre"). Devuelve `{ day, month }` o null. Misma extracción cuidadosa que usa `getAvailability`
 * (`specificDay`): EXCLUYE las horas a propósito —"a las 3", "18:15", "9 hrs" NO son un día— para no
 * bloquear un agendamiento legítimo. Vive a nivel de módulo porque la usa también la GUARDA DE DÍA de
 * `createAppointment` (caso Claudio): si el paciente pidió un día y el cupo resuelto cae en otro, no
 * se agenda el equivocado. No resuelve la fecha completa (eso depende de HOY); solo el día (y el mes
 * si lo dijo), que es lo que la guarda necesita para comparar contra el día civil del slot.
 */
export function diaDelMesPedido(text: string | undefined | null): { day: number; month: number | null } | null {
  const t = (text ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  if (!t) return null;
  const WD = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
  const MESES: Record<string, number> = { enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7, septiembre: 8, setiembre: 8, octubre: 9, noviembre: 10, diciembre: 11 };
  let day: number | null = null;
  let month: number | null = null;
  const m1 = t.match(/\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/);
  if (m1) { day = parseInt(m1[1], 10); month = MESES[m1[2]]; }
  if (day == null) {
    for (const name of WD) {
      // "<weekday> <número>" pelado — una HORA tras el día NO cuenta ("miércoles 15:15", "jueves 9 hrs").
      const mm = t.match(new RegExp(`\\b${name}s?\\s+(\\d{1,2})\\b(?!\\s*[:.]\\d|\\s*(?:hrs?|horas?|h\\b))`));
      if (mm) { day = parseInt(mm[1], 10); break; }
    }
  }
  if (day == null) {
    // "el 9", "para el 16" — pero NO una hora ("a las 9", "9:30", "9 de la tarde").
    const mm = t.match(/\b(?:el|para el|del)\s+(?:dia\s+)?(\d{1,2})\b(?!\s*[:.h]|\s*(?:hrs?|horas?|am|pm|de la|y media|y cuarto))/);
    if (mm) day = parseInt(mm[1], 10);
  }
  if (day == null || day < 1 || day > 31) return null;
  return { day, month };
}

/** Tools estándar de la plataforma (sección 29). */
/**
 * Cómo dicen los proveedores de agenda "esa hora ya no está": Cláriva con 409/slot_taken, la
 * agenda nativa con "doble reserva evitada" o "ya no está disponible" (Google), y la reserva
 * definitiva de la nativa con `slot_taken`.
 */
const HORA_OCUPADA = /409|slot_taken|ya tiene una cita|doble reserva|ya no est[aá] disponible/i;

/**
 * La hora EXACTA que pidió el paciente ("a las 16:00", "a las 4 de la tarde", "16 hrs", "16:30"),
 * en HH:MM de 24 horas, o `null`. No toma las condiciones ("después de las 18", "antes de las
 * 12"): esas las maneja el filtro de franja horaria.
 */
export function horaExactaDelTexto(texto: string | undefined | null): string | null {
  const t = (texto ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  if (/(despues|mas tarde|a partir|desde|antes|hasta)\s+(de\s+)?las?\s+\d/.test(t)) return null;
  const m =
    t.match(/\ba\s+las?\s+(\d{1,2})(?:[:.](\d{2})(?!\d))?(?!\d|[.,]\d)\s*(hrs?\b|horas\b|de la (?:tarde|noche|manana)|pm|am)?/) ??
    // Los minutos no van seguidos de otro dígito: «12.345.678-5» es un RUT, no las 12:34 (ronda 4).
    t.match(/\b(\d{1,2})[:.](\d{2})(?!\d)\s*(hrs?\b|horas\b|de la (?:tarde|noche|manana)|pm|am)?/) ??
    t.match(/\b(\d{1,2})\s*(hrs?)\b/);
  if (!m) return null;
  let h = parseInt(m[1]!, 10);
  const min = m[2] && /^\d{2}$/.test(m[2]) ? parseInt(m[2], 10) : 0;
  const cola = (m[3] ?? m[2] ?? "").toString();
  if (h < 12 && /(tarde|noche|pm)/.test(cola)) h += 12;
  // "a las 4" en una agenda es las 16:00, no las 4 de la madrugada.
  else if (h >= 1 && h <= 7 && !/(am|manana)/.test(cola)) h += 12;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/**
 * El servicio del catálogo que nombró el modelo: por código exacto, por código o nombre sin
 * tildes/guiones/mayúsculas, o por UNA sola coincidencia parcial del nombre. `null` si no es
 * ninguno: ahí no se adivina.
 */
export function resolverServicio<T extends { code: string; name: string }>(catalogo: readonly T[], pedido: string): T | null {
  const norm = (x: string) => (x ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();
  const p = norm(pedido);
  if (!p) return null;
  const exacto = catalogo.find((c) => c.code === pedido) ?? catalogo.find((c) => norm(c.code) === p || norm(c.name) === p);
  if (exacto) return exacto;
  const parcial = catalogo.filter((c) => {
    const n = norm(c.name);
    return n.length >= 4 && p.length >= 4 && (n.includes(p) || p.includes(n));
  });
  if (parcial.length === 1) return parcial[0]!;
  // Por PALABRAS que distinguen: "sesion_laser_cara" es la "Sesión láser (zona)" (ronda 5: el bot
  // le dijo a la clienta que no había láser para la cara). Solo si UN servicio comparte alguna.
  const fichas = (x: string) => norm(x).split(" ").filter((w) => w.length >= 4 && !PALABRAS_GENERICAS.has(w));
  const pedidas = new Set(fichas(pedido));
  const porPalabra = catalogo.filter((c) => [...fichas(c.name), ...fichas(c.code)].some((w) => pedidas.has(w)));
  return porPalabra.length === 1 ? porPalabra[0]! : null;
}

/** Palabras que aparecen en muchos servicios y no dicen cuál es. */
const PALABRAS_GENERICAS = new Set(["sesion", "sesiones", "zona", "zonas", "consulta", "servicio", "general", "atencion", "hora", "cita", "para", "plan", "clase", "clases"]);

export function buildCoreTools(): ToolDefinition<any, any>[] {
  const isoDate = z.string().describe("Fecha ISO YYYY-MM-DD");

  const slotWhen = new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hour12: false });

  // Caché de horarios por conversación. getAvailability guarda los slots reales y devuelve
  // ids CORTOS AUTODESCRIPTIVOS con día y hora (h0409-1015 = día 04-09 a las 10:15).
  // Con ids opacos (h1, h2…) el modelo renumeraba la lista al paciente y luego mapeaba
  // MAL la elección (caso Macarena: eligió 10:15 y agendó h1=09:15). Con el día y la
  // hora EN el id, la elección del paciente coincide textualmente con el id correcto.
  // buildCoreTools se ejecuta 1 vez → la Map es de proceso; se limpia por antigüedad.
  type CachedSlot = { start: string; end: string; professionalId: string; clinicId: string; serviceId?: string };
  // Clave por org+conversación: nunca compartir estado entre tenants (el probador
  // u otro runtime podría reutilizar ids de conversación).
  const cacheKey = (ctx: ToolContext) => `${ctx.organizationId}:${ctx.conversationId ?? "default"}`;
  const slotCache = new Map<string, { slots: Map<string, CachedSlot>; at: number }>();
  const slotIdFmt = new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const slotId = (startIso: string): string => {
    const p = new Map(slotIdFmt.formatToParts(new Date(startIso)).map((x) => [x.type, x.value]));
    // Padding MANUAL: Intl con "2-digit" a veces devuelve "9" sin cero (según ICU) →
    // los ids no calzaban con el formato documentado (hDDMM-HHMM) y el modelo los
    // "corregía" reconstruyéndolos mal (caso Juan Fuica: h99-1530 → mandó h0409-1530).
    const pad = (v?: string) => String(v ?? "").padStart(2, "0");
    return `h${pad(p.get("day"))}${pad(p.get("month"))}-${pad(p.get("hour"))}${pad(p.get("minute"))}`;
  };
  const putSlots = (convId: string, slots: CachedSlot[]): Map<string, CachedSlot> => {
    const byId = new Map(slots.map((s) => [slotId(s.start), s]));
    slotCache.set(convId, { slots: byId, at: Date.now() });
    if (slotCache.size > 1000) for (const [k, v] of slotCache) if (Date.now() - v.at > 30 * 60000) slotCache.delete(k);
    return byId;
  };
  const SLOTS_TTL_MS = 10 * 60000;
  const getSlot = (convId: string, id: string): CachedSlot | null => {
    const c = slotCache.get(convId);
    if (!c) return null;
    // Lista vencida: obliga a reconsultar getAvailability (evita agendar de una lista
    // vieja cuando el paciente ya cambió de día/semana — caso "viernes 10" de Julio).
    if (Date.now() - c.at > SLOTS_TTL_MS) return null;
    const key = String(id).trim().toLowerCase();
    const direct = c.slots.get(key);
    if (direct) return direct;
    // TOLERANCIA (día/mes invertidos): el modelo arma el id como hMMDD en vez de hDDMM
    // (caso Margarita: "26 de octubre 09:15" → h1026-0915 en vez de h2610-0915). Si al
    // intercambiar las DOS mitades del bloque de fecha calza un slot cacheado, se usa ese.
    const swap = key.match(/^h?(\d{2})(\d{2})-(\d{3,4})$/);
    if (swap) {
      const alt = `h${swap[2]}${swap[1]}-${swap[3].padStart(4, "0")}`;
      const hit = c.slots.get(alt);
      if (hit) return hit;
    }
    // TOLERANCIA: el modelo a veces RECONSTRUYE el id en vez de copiarlo (caso Juan
    // Fuica: la lista traía h99-1530 y mandó h0409-1530 imitando el ejemplo). Si la
    // HORA del id (tras el guión) identifica UN ÚNICO slot cacheado, se usa ese; si es
    // ambigua (misma hora en dos días de la lista), null → el modelo debe reconsultar.
    const m = key.match(/(\d{3,4})\s*$/);
    if (m) {
      const hhmm = m[1].padStart(4, "0");
      const hits = [...c.slots.entries()].filter(([k]) => k.endsWith(`-${hhmm}`));
      if (hits.length === 1) return hits[0][1];
    }
    return null;
  };
  // Cupos cacheados (lista fresca) que caen a la MISMA hora que `id`, en CUALQUIER día. Sirve
  // para desambiguar cuando la lista ofreció la misma hora en varios días (p.ej. miércoles,
  // jueves y viernes a las 15:15) y el paciente eligió "miércoles 15:15": NO es que la hora
  // esté tomada, es que falta el día. getSlot devuelve null en ese caso (hits !== 1).
  const slotsSameHour = (convId: string, id: string): CachedSlot[] => {
    const c = slotCache.get(convId);
    if (!c || Date.now() - c.at > SLOTS_TTL_MS) return [];
    const m = String(id).trim().toLowerCase().match(/(\d{3,4})\s*$/);
    if (!m) return [];
    const hhmm = m[1].padStart(4, "0");
    return [...c.slots.values()].filter((sl) => slotId(sl.start).endsWith(`-${hhmm}`));
  };

  // GUARDIA anti doble-agendamiento: el modelo a veces llama createAppointment varias
  // veces en el mismo turno (dos slots distintos + reintentos) → creaba 2-3 citas reales
  // y luego chocaba (409) contra su propia cita. Una vez agendada una cita en la
  // conversación, no se crea otra dentro de la ventana; se devuelve la ya creada.
  const BOOKING_LOCK_MS = 3 * 60000;
  const bookedCache = new Map<string, { appt: SchedAppointment; cuando: string; at: number }>();
  // LA HORA QUE EL PACIENTE YA PIDIÓ, por conversación. Ronda 4 de la prueba funcional
  // (3-dic-2026): pidió «el sábado a las 16:00», el bot le preguntó el servicio, y en el turno
  // siguiente («Corte + barba») el mensaje ya no traía la hora: la muestra dejó afuera las 16:00
  // y el bot le dijo «las 16:00 no están disponibles» estando libres. Al minuto se las dieron a
  // otro cliente. Se recuerda 30 min y se borra al agendar.
  const HORA_PEDIDA_MS = 30 * 60000;
  const horaPedidaCache = new Map<string, { hhmm: string; dia: string | null; at: number }>();
  const horaChile = (iso: string) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/Santiago", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
  const diaChile = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));

  return [
    {
      name: "getServices",
      description:
        "Lista los servicios/tratamientos que ofrece la clínica con duración y precio reales. Úsala antes de hablar de servicios o valores.",
      inputSchema: z.object({}),
      async execute(ctx) {
        return services(ctx).listServices();
      },
    },
    {
      name: "getServicePrice",
      description: "Obtiene el precio y detalle REAL de un servicio por su código. Nunca inventes precios.",
      inputSchema: z.object({ serviceCode: z.string().describe("Código del servicio, p.ej. implante_unitario") }),
      async execute(ctx, input: { serviceCode: string }) {
        const svc = await services(ctx).getServiceByCode(input.serviceCode);
        return svc ?? { error: "Servicio no encontrado; usa getServices para ver los códigos válidos" };
      },
    },
    {
      name: "getProfessionals",
      description: "Lista los profesionales de la clínica, opcionalmente filtrados por servicio.",
      inputSchema: z.object({ serviceCode: z.string().optional() }),
      async execute(ctx, input: { serviceCode?: string }) {
        return services(ctx).listProfessionals(input.serviceCode);
      },
    },
    {
      name: "getAvailability",
      description:
        "Consulta disponibilidad REAL de horas. Úsala siempre antes de ofrecer horarios; nunca inventes. Si el paciente pide 'en la mañana' o 'en la tarde', pasa `franja` (manana = 09:00–13:59, tarde = desde las 14:00) — sin eso solo verías las horas más tempranas. Cada opción trae `id` (úsalo tal cual en createAppointment) y `cuando` (día+fecha+hora reales para mostrar al paciente).",
      inputSchema: z.object({
        serviceCode: z.string().optional(),
        professionalId: z.string().optional(),
        fromDate: isoDate.optional(),
        toDate: isoDate.optional(),
        diasSemana: z
          // El modelo suele mandar el día CON tilde ("miércoles", "sábado") y el enum estricto lo
          // rechazaba → gastaba una llamada en un error de validación. Normalizamos (minúsculas y
          // sin tildes) antes del enum para aceptar ambas formas.
          .array(z.preprocess((v) => (typeof v === "string" ? v.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "") : v), z.enum(["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"])))
          .optional()
          .describe("Si el paciente nombra DÍAS DE LA SEMANA (ej. 'jueves o viernes'), pásalos AQUÍ como lista (['jueves','viernes']) EN VEZ de calcular tú la fecha: el sistema resuelve las fechas reales correctas. No calcules fromDate para días de semana."),
        franja: z.enum(["manana", "tarde"]).optional().describe("Filtro horario: manana = 09:00–13:59, tarde = desde las 14:00. Úsalo SIEMPRE que el paciente pida mañana/tarde."),
        durationMin: z.number().int().positive().max(480).optional().describe("Duración de la cita en minutos. Al REAGENDAR, pasa la duracionMin que te dio getPatientAppointments para conservar la duración original."),
      }),
      async execute(ctx, input: { serviceCode?: string; professionalId?: string; fromDate?: string; toDate?: string; diasSemana?: string[]; franja?: "manana" | "tarde"; durationMin?: number }) {
        // Blindaje de fechas: el modelo a veces manda fechas pasadas (p.ej. "2023-…").
        // Se ancla el inicio desde HOY (Chile) y se RESPETA el rango que pidió el modelo
        // (si pide un día, se le dan las horas de ESE día, sin mezclar días lejanos).
        const todayChile = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
        // DÍAS DE SEMANA: el modelo ERRA al convertir "jueves/viernes" → fecha aunque tenga la tabla
        // del calendario (caso Susan: pidió jueves/viernes y consultó martes 20 / miércoles 21).
        // Si vienen `diasSemana`, IGNORAMOS el fromDate del modelo y barremos la ventana completa,
        // filtrando por el día de semana REAL de cada cupo. Determinista, no depende del modelo.
        const WDMAP: Record<string, number> = { domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6 };
        // Preferimos los días que pasó el modelo; si NO pasó ninguno, los EXTRAEMOS del último
        // mensaje del paciente (ctx.lastUserText). gpt-4o-mini ignora el parámetro diasSemana y
        // además calcula MAL la fecha del día (caso Susan: pidió jueves/viernes y el modelo consultó
        // martes/miércoles). Extraer la palabra del texto es determinista y no depende del modelo.
        const wdFromModel = input.diasSemana?.length ? input.diasSemana.map((d) => WDMAP[d]).filter((n) => n != null) : [];
        const wdFromText = (): number[] => {
          const t = (ctx.lastUserText ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
          if (!t) return [];
          const out: number[] = [];
          for (const [name, n] of Object.entries(WDMAP)) if (new RegExp(`\\b${name}s?\\b`).test(t)) out.push(n);
          return out;
        };
        const wdList = wdFromModel.length ? wdFromModel : wdFromText();
        // DÍA ESPECÍFICO DEL MES pedido por el paciente ("el 9", "lunes 9", "9 de noviembre"):
        // determinista desde el texto. CAUSA RAÍZ del "pide el 9 y el bot insiste con el 16": antes
        // solo se miraba el día de la SEMANA (wdFromText) y el NÚMERO del día se descartaba, así que
        // el bot abanicaba TODOS los lunes y, si el 9 estaba lleno, ofrecía el 16 SIN avisar que el 9
        // no tenía. Ahora, si el paciente nombra un día concreto, se consulta ESE día y, si no hay,
        // se DICE y se ofrecen los más cercanos con cupo (sin saltar mudo a otra fecha).
        const MESMAP: Record<string, number> = { enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7, septiembre: 8, setiembre: 8, octubre: 9, noviembre: 10, diciembre: 11 };
        const fmtDia = (ymd: string) => new Intl.DateTimeFormat("es-CL", { timeZone: "America/Santiago", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${ymd}T12:00:00Z`));
        const addDays = (ymd: string, n: number) => new Date(new Date(`${ymd}T00:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
        const win28 = addDays(todayChile, 28);
        // HORIZONTE máximo que SÍ consultamos cuando el paciente nombra una fecha LEJANA (la agenda
        // de la clínica suele estar abierta meses). Caso Ricardo Heise (26-nov-2026): pidió "después
        // del 5 de enero" (~6 semanas) y el bot, que solo miraba 28 días, DESCARTÓ el día pedido,
        // consultó nov-dic, y el modelo afirmó "no hay en enero" → el paciente se fue a otra clínica
        // HABIENDO cupos. Más allá de este horizonte no se niega: se deriva a una persona.
        const winMax = addDays(todayChile, 150);
        const specificDay = (): { ymd: string; conflict: boolean } | null => {
          const t = (ctx.lastUserText ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
          if (!t) return null;
          let day: number | null = null, month: number | null = null, wdWanted: number | null = null;
          const m1 = t.match(/\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/);
          if (m1) { day = parseInt(m1[1], 10); month = MESMAP[m1[2]]; }
          if (day == null) {
            for (const [name, n] of Object.entries(WDMAP)) {
              // Excluir una HORA tras el día ("miércoles 15:15" NO es el día 15; "jueves 9 hrs"
              // NO es el día 9): solo cuenta un número de día "pelado".
              const mm = t.match(new RegExp(`\\b${name}s?\\s+(\\d{1,2})\\b(?!\\s*[:.]\\d|\\s*(?:hrs?|horas?|h\\b))`));
              if (mm) { day = parseInt(mm[1], 10); wdWanted = n; break; }
            }
          }
          if (day == null) {
            // "el 9", "el dia 9", "para el 16" — pero NO una hora ("a las 9", "9:30", "9 hrs", "9 de la tarde").
            const mm = t.match(/\b(?:el|para el|del)\s+(?:dia\s+)?(\d{1,2})\b(?!\s*[:.h]|\s*(?:hrs?|horas?|am|pm|de la|y media|y cuarto))/);
            if (mm) day = parseInt(mm[1], 10);
          }
          if (day == null || day < 1 || day > 31) return null;
          const [ty, tm, td] = todayChile.split("-").map(Number);
          // Escaneo hasta ~6 meses: para que un día de un mes lejano ("5 de enero", "el 15 de marzo")
          // también resuelva a su fecha real, no solo los próximos 2 meses.
          for (let i = 0; i <= 185; i++) {
            const d = new Date(Date.UTC(ty, tm - 1, td + i));
            if (d.getUTCDate() === day && (month == null || d.getUTCMonth() === month)) {
              return { ymd: d.toISOString().slice(0, 10), conflict: wdWanted != null && d.getUTCDay() !== wdWanted };
            }
          }
          return null;
        };
        const pedido = specificDay();
        if (pedido?.conflict) {
          // "lunes 9" pero el 9 cae otro día: no adivinar, aclarar.
          return { aclararFecha: true, nota: "El paciente nombró un día de la semana y un número de día que NO coinciden en el calendario (p.ej. 'lunes 9' cuando el 9 cae otro día). Con calidez, pregúntale a qué fecha exacta se refiere y recién entonces vuelve a consultar; no ofrezcas horas hasta aclararlo." };
        }
        // MES nombrado SIN día concreto ("en enero", "para febrero", "a fines de marzo"): se ancla al
        // 1.º de ese mes (o a hoy si es el mes en curso) y se trata como fecha pedida, para ofrecer
        // horas DE ESE MES en vez de negar. Sin esto, "en febrero" caía al camino genérico (próximos
        // 28 días) y el modelo volvía a decir "no hay en febrero".
        const mesPedido = (): string | null => {
          if (pedido) return null;
          const t = (ctx.lastUserText ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
          const mm = t.match(/\b(?:en|para|durante|a fines de|a fin de|a principios de|a mediados de|el mes de|mes de)\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/);
          if (!mm) return null;
          const mes = MESMAP[mm[1]];
          const [ty, tm] = todayChile.split("-").map(Number);
          const primEsteAnio = new Date(Date.UTC(ty, mes, 1)).toISOString().slice(0, 10);
          if (primEsteAnio >= todayChile) return primEsteAnio; // este año, aún no empieza
          if (mes === tm - 1) return todayChile; // mes EN CURSO → desde hoy
          return new Date(Date.UTC(ty + 1, mes, 1)).toISOString().slice(0, 10); // ya pasó → el año que viene
        };
        // Día/mes que el paciente nombró (día concreto o 1.º del mes). Si cae a MÁS de ~5 meses, no
        // mostramos grilla tan lejos pero TAMPOCO negamos: se reasegura y se deriva a una persona.
        const diaAnclado = pedido?.ymd ?? mesPedido();
        if (diaAnclado && diaAnclado > winMax) {
          return {
            fechaLejana: true,
            nota: `El paciente pidió una fecha a varios meses (${fmtDia(diaAnclado)} o más adelante). SÍ agendamos tan adelante; solo que no puedo mostrarte la grilla tan lejos. NUNCA le digas que no hay disponibilidad ni que está lleno. Con calidez, dile que con gusto le reservamos para esa fecha y usa transferToHuman para que una persona coordine el día exacto. No lo dejes sin respuesta.`,
          };
        }
        // Filtro de DÍA EXACTO: solo cuando nombró un día puntual (un mes entero va por rango, abanicando).
        const diaExacto = pedido && pedido.ymd >= todayChile && pedido.ymd <= winMax ? pedido.ymd : null;
        // ANCLA de la ventana: el día exacto o el 1.º del mes. Hasta `winMax`, no solo 28 días.
        const ancla = diaAnclado && diaAnclado >= todayChile && diaAnclado <= winMax ? diaAnclado : null;
        // ¿La fecha pedida es LEJANA (más allá de la ventana por defecto de 28)? Entonces la consulta
        // se ANCLA alrededor de esa fecha, no desde hoy: así el proveedor devuelve ESE mes (no trae 5
        // meses de cupos) y el "más cercano con cupo" ofrece fechas de ESE mes, no de esta semana.
        const diaLejano = Boolean(ancla && ancla > win28);
        const diaPedido = diaExacto; // el camino de "día exacto" (abajo) solo para un día puntual
        const wantWD = !ancla && wdList.length ? new Set(wdList) : null;
        const from = ancla
          ? diaExacto && !diaLejano
            ? todayChile // día puntual CERCANO: la ventana hoy..+28 ya lo cubre y el filtro lo extrae
            : ancla // día puntual lejano, o un mes (cercano o lejano): se ancla en la fecha pedida
          : wantWD
            ? todayChile
            : input.fromDate && input.fromDate >= todayChile
              ? input.fromDate
              : todayChile;
        const plus = (days: number) => addDays(from, days);
        // Ventana de 28 días DESDE `from`: si es una fecha lejana, barre ~4 semanas alrededor de ella;
        // si no, los próximos 28 días (el profesional copado 2 semanas igual encuentra el cupo próximo).
        const wide = plus(28);
        const to = wantWD || ancla ? wide : input.toDate && input.toDate >= from ? input.toDate : plus(28);
        const sched = services(ctx).scheduling;
        // EL SERVICIO TIENE QUE EXISTIR (agenda nativa). En la prueba funcional del 3-dic-2026 el
        // cliente pidió "limpieza profunda" en un negocio que solo tiene Instalación y Visita de
        // diagnóstico: el modelo inventó `serviceCode: "limpieza_profunda"`, la consulta lo aceptó
        // y el bot agendó un servicio que no existe, sin precio y con una duración cualquiera. Se
        // reconoce el código o el NOMBRE (sin tildes ni guiones); si no es ninguno, el bot recibe
        // la lista real y la orden de no agendarlo. Las agendas externas traen su propio catálogo.
        let serviceCode = input.serviceCode;
        if (serviceCode && sched.kind === "native") {
          const catalogo = await services(ctx).listServices().catch(() => []);
          if (catalogo.length) {
            const real = resolverServicio(catalogo, serviceCode);
            if (!real) {
              return {
                servicioNoExiste: true,
                pedido: serviceCode,
                servicios: catalogo.slice(0, 12).map((c) => ({ code: c.code, nombre: c.name, precio: c.price && c.price > 0 ? c.price : null })),
                nota: `"${serviceCode}" NO es un servicio de este negocio. NO lo agendes ni le inventes precio ni duración. Dile al cliente en una frase cuáles SÍ hay (los de esta lista) y pregúntale cuál quiere; si no es ninguno, ofrécele que una persona del equipo le responda (transferToHuman).`,
              };
            }
            serviceCode = real.code;
          }
        }
        // RESOLUCIÓN DE PROFESIONAL: el modelo a veces manda el NOMBRE ("Javier Hernán Aedo Mella",
        // "Dr. Aedo") en professionalId en vez del id. Cláriva, al recibir un id que no reconoce,
        // devuelve VACÍO → `all` vacío → sinCupos → el bot escala "no hay hasta [fin de ventana]"
        // HABIENDO horas (caso real Daisy: a las 12:16 con el id salían 8 horas incl. jueves 29; a las
        // 12:17 con el NOMBRE, sinCupos). Resolvemos nombre→id contra la lista real; si no se reconoce,
        // NO mandamos basura al proveedor (mejor consultar todos los habilitados que forzar un id inexistente).
        let resolvedProfId = input.professionalId;
        if (input.professionalId) {
          const pros = await sched.getProfessionals(ctx.clinicId ?? undefined).catch(() => []);
          if (pros.length && !pros.some((p) => p.id === input.professionalId)) {
            const norm = (s: string) =>
              (s ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/\b(dr|dra|doc|doctor|doctora)\.?/g, "").replace(/\s+/g, " ").trim();
            const ni = norm(input.professionalId);
            let m = ni ? pros.filter((p) => { const np = norm(p.name); return np === ni || np.includes(ni) || ni.includes(np); }) : [];
            if (m.length !== 1 && ni) {
              const toks = ni.split(" ").filter((t) => t.length >= 4);
              m = pros.filter((p) => { const np = norm(p.name); return toks.some((t) => np.includes(t)); });
            }
            // match único por nombre → su id; ambiguo o sin match → undefined (consulta todos los habilitados).
            resolvedProfId = m.length === 1 ? m[0].id : undefined;
          }
        }
        // REAGENDAMIENTO = MISMO PROFESIONAL. Si el modelo NO fijó profesional y el paciente YA tiene
        // una cita activa futura, esto es casi siempre un reagendamiento: fijamos SU profesional para
        // NO ofrecerle horas de otro. Bug real (Digital-Dent): a los pacientes de la Dra. Vargas / Dr.
        // Aedo el bot les ofrecía y agendaba con otro profesional (Pabst) porque, sin profesional fijo,
        // la consulta traía los cupos de cualquiera. Determinista; si el paciente tiene citas activas con
        // VARIOS profesionales distintos NO adivinamos (se deja sin fijar). La instrucción de prompt no
        // bastaba; esto lo blinda. createAppointment además RECHAZA agendar con otro profesional.
        let pinnedProfId: string | null = null;
        // Al REAGENDAR, la hora nueva conserva la MISMA duración que la cita ORIGINAL (petición del
        // dueño: una cita de 60 min se reagenda a 60, una de 15 a 15). Si el paciente tiene UNA sola
        // cita futura activa, tomamos SU duración para consultar la disponibilidad CON esa duración
        // (así el cupo ofrecido sí cabe). El "mover" de createAppointment además la fija de forma dura.
        // Determinista; no depende de que el modelo acuerde pasar durationMin.
        let pinnedDurMin: number | null = null;
        if (!input.professionalId) {
          try {
            const phoneP = (await services(ctx).contactInfo()).phone;
            if (phoneP) {
              const nowMs = Date.now();
              const futuras = ((await sched.getPatientAppointments(phoneP)) ?? []).filter(
                (a) => (a.status === "pending" || a.status === "confirmed") && new Date(a.start).getTime() > nowMs && a.professionalId,
              );
              const profIds = [...new Set(futuras.map((a) => a.professionalId))];
              if (profIds.length === 1) { resolvedProfId = profIds[0]; pinnedProfId = profIds[0]; }
              if (futuras.length === 1) {
                const f = futuras[0];
                const sMs = new Date(f.start).getTime();
                const eMs = new Date(f.end).getTime();
                if (Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs) pinnedDurMin = Math.round((eMs - sMs) / 60000);
              }
            }
          } catch { /* no se pudo consultar las citas → seguimos sin fijar (comportamiento anterior) */ }
        }
        const query = { serviceId: serviceCode, professionalId: resolvedProfId, clinicId: ctx.clinicId ?? undefined, durationMin: input.durationMin ?? pinnedDurMin ?? undefined };
        // FRANJA (hora de Chile): sin este filtro, el tope de opciones dejaba solo las horas más
        // tempranas y el modelo concluía "no hay tarde" aunque sí había.
        const hourChile = (iso: string) => parseInt(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Santiago", hour: "2-digit", hour12: false }).format(new Date(iso)), 10);
        // FRANJA EFECTIVA: el modelo a veces OLVIDA pasar `franja` aunque el paciente pidió
        // explícitamente "en la tarde"/"en la mañana" (caso real Marcelo, 17-dic: pidió tarde, el
        // modelo NO mandó franja → el día traía mañana+tarde y el muestreo ocultó la tarde → el
        // bot dijo "no hay tarde" y se perdió al paciente). Se infiere del texto como respaldo
        // determinista; CONSERVADOR: NO toma el "mañana" de "para mañana" (= día siguiente), solo
        // frases claras de franja ("en/por/de la mañana/tarde").
        const txtFranja = (ctx.lastUserText ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
        const franjaEf: "manana" | "tarde" | undefined =
          input.franja ??
          (/\b(?:por|en|de)\s+la\s+tarde\b/.test(txtFranja)
            ? "tarde"
            : /\b(?:por|en|de)\s+la\s+manana\b|\bde\s+manana\b/.test(txtFranja)
              ? "manana"
              : undefined);
        const enFranja = (iso: string) => !franjaEf || (franjaEf === "manana" ? hourChile(iso) < 14 : hourChile(iso) >= 14);
        // HORA LÍMITE pedida por el paciente ("después de las 18", "más tarde de las 10", "antes de las
        // 12"): la FRANJA (mañana<14/tarde>=14) es demasiado gruesa para esto y el modelo la pasa mal
        // (caso Sandra: pidió "más tarde de las 10" y el bot le dijo "solo las 09:15" habiendo muchas
        // después de las 10). Extraemos la hora del TEXTO del paciente — determinista — y MANDA sobre la
        // franja. Así "después de las 18" devuelve TODO lo de 18:00 en adelante, sin importar la franja.
        const htext = (ctx.lastUserText ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
        // Ajuste 12h→24h: "las 6 de la tarde/noche" = 18:00 (no 6:00).
        const adjHora = (numStr: string, tail: string): number => {
          let h = parseInt(numStr, 10);
          if (h < 12 && /\b(tarde|noche)\b/.test(tail)) h += 12;
          return Math.max(0, Math.min(24, h));
        };
        let minHora: number | null = null;
        let maxHora: number | null = null;
        let mMin = htext.match(/(?:despues|mas tarde|a partir|desde|pasad[ao]s?|como|tipo|a eso)\s+(?:de\s+)?las?\s+(\d{1,2})(?:[:.]\d{2})?\s*(de la (?:tarde|noche|manana)|pm|am)?/);
        if (!mMin) mMin = htext.match(/las?\s+(\d{1,2})(?:[:.]\d{2})?\s*(de la (?:tarde|noche|manana))?\s+(?:hrs?\.?\s+)?en adelante/);
        if (mMin) minHora = adjHora(mMin[1], mMin[2] ?? "");
        const mMax = htext.match(/(?:antes|hasta)\s+(?:de\s+)?las?\s+(\d{1,2})(?:[:.]\d{2})?\s*(de la (?:tarde|noche|manana)|pm|am)?/);
        if (mMax) maxHora = adjHora(mMax[1], mMax[2] ?? "");
        const hasHora = minHora != null || maxHora != null;
        const enHora = (iso: string) => {
          const h = hourChile(iso);
          if (minHora != null && h < minHora) return false;
          if (maxHora != null && h >= maxHora) return false;
          return true;
        };
        // Predicado de "hora del día": si el paciente dio hora Y franja, deben cumplirse AMBAS
        // ("mañana después de las 10" = 10:00–13:59). Si solo dio hora, manda la hora; si solo franja,
        // la franja; si nada, todo pasa.
        const enTramo = (iso: string) => (!hasHora || enHora(iso)) && enFranja(iso);
        const WDSHORT: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
        const wdChile = (iso: string) => WDSHORT[new Intl.DateTimeFormat("en-US", { timeZone: "America/Santiago", weekday: "short" }).format(new Date(iso))] ?? -1;
        const enDia = (iso: string) => !wantWD || wantWD.has(wdChile(iso));
        // Traemos la ventana ancha UNA vez y aplicamos filtros progresivamente más laxos (sin más
        // llamadas al proveedor). RESPALDOS para NO devolver "sinCupos" si hay horas reales cerca:
        // el modelo interpretaba el vacío como "no hay nada" y escalaba/negaba días que ni consultó.
        let all: Awaited<ReturnType<typeof sched.getAvailableSlots>>;
        try {
          all = (await sched.getAvailableSlots({ ...query, from, to: wide })) ?? [];
        } catch {
          // No se pudo CONSULTAR la agenda (proveedor caído/timeout/credenciales). NO es lo mismo
          // que "no hay horas": si el bot lo dijera, el paciente se iría creyendo que está lleno.
          return {
            errorAgenda: true,
            nota: "No pude consultar la agenda en este momento por un problema técnico temporal. NO digas que no hay horas ni que está lleno. Dile al paciente con calidez que tuviste un inconveniente para revisar la agenda y que en un ratito le confirmas; si insiste o es urgente, usa transferToHuman para que una persona lo coordine.",
          };
        }
        let ensanchado = false;
        let tramoRelajado = false;
        let diaRelajado = false;
        let diaPedidoSinCupos = false;
        let franjaRelajadaEnDia = false;
        let slots: typeof all;
        if (diaPedido) {
          // DÍA ESPECÍFICO: primero SOLO ese día (con tramo si lo pidió), luego ese día sin tramo.
          slots = all.filter((s) => s.start.slice(0, 10) === diaPedido && enTramo(s.start));
          if (!slots.length) {
            const mismoDia = all.filter((s) => s.start.slice(0, 10) === diaPedido);
            if (mismoDia.length) { slots = mismoDia; franjaRelajadaEnDia = hasHora || Boolean(franjaEf); }
          }
          if (!slots.length) {
            // ESE día NO tiene horas: ofrecer las más cercanas CON cupo, DICIÉNDOLO (no saltar mudo).
            diaPedidoSinCupos = true;
            slots = all.filter((s) => enTramo(s.start));
            if (!slots.length) slots = all;
          }
        } else {
          slots = all.filter((s) => enTramo(s.start) && enDia(s.start) && (wantWD || s.start.slice(0, 10) <= to));
          if (!slots.length) {
            // 1) ensanchar fechas (toda la ventana), manteniendo tramo horario + día.
            slots = all.filter((s) => enTramo(s.start) && enDia(s.start));
            ensanchado = slots.length > 0;
          }
          if (!slots.length && (hasHora || franjaEf)) {
            // 2) soltar el tramo horario (franja/hora), mantener el día pedido.
            slots = all.filter((s) => enDia(s.start));
            tramoRelajado = slots.length > 0;
          }
          if (!slots.length && wantWD) {
            // 3) soltar el día pedido (no había NADA ese día): ofrecer otros días reales (con tramo si se pidió).
            slots = all.filter((s) => enTramo(s.start));
            diaRelajado = slots.length > 0;
          }
          if (!slots.length) {
            // 4) soltar todo: cualquier hora real del rango.
            slots = all;
          }
        }
        if (!slots.length) {
          // Vacío de verdad: NO hay NINGUNA hora en ~28 días. Recién aquí el modelo puede afirmar que
          // no hay disponibilidad y derivar a una persona.
          return {
            sinCupos: true,
            rangoConsultado: { desde: from, hasta: wide, ...(franjaEf ? { franja: franjaEf } : {}) },
            nota: pinnedProfId
              ? `No hay NINGUNA hora disponible con el profesional del paciente entre ${from} y ${wide}. Como está REAGENDANDO y su profesional no tiene horas, discúlpate con calidez y usa derivarReagendamiento (libera su hora actual y deriva al equipo para reagendarlo con su mismo profesional). NO le ofrezcas otro profesional.`
              : `No hay NINGUNA hora disponible entre ${from} y ${wide} (ya revisé todo el rango, horarios y días). Discúlpate con calidez y deriva a una persona con transferToHuman para coordinar.`,
          };
        }
        // Orden cronológico garantizado (ISO ordena por fecha/hora).
        slots.sort((a, b) => a.start.localeCompare(b.start));
        // ABANICO POR DÍA: si hay cupos en VARIOS días, mostramos hasta 2 por día (8 en total)
        // para que el paciente vea varias FECHAS. Antes tomábamos las 6 más cercanas y se
        // apelotonaban en 1-2 días: el modelo concluía "no hay el viernes" cuando el viernes SÍ
        // tenía cupos, solo que quedaban fuera de las 6 primeras (caso David: ofreció mié/jue y
        // negó el viernes aunque había 4 horas). Si todos los cupos son del MISMO día (consulta
        // de un día puntual), mostramos las 6 primeras de ese día.
        const dayOf = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
        const distinctDays = new Set(slots.map((s) => dayOf(s.start)));
        // Si el paciente NO acotó franja/hora, el muestreo NO puede ocultar una franja entera (CAUSA
        // RAÍZ caso Marcelo: el modelo olvidó `franja:"tarde"`, el día traía mañana+tarde y se ofrecían
        // solo las primeras = mañana → el bot afirmó "no hay tarde" y se perdió al paciente). Cuando no
        // hay filtro de tramo, repartimos mañana/tarde tanto en un día puntual como en el abanico.
        const tramoActivo = Boolean(franjaEf) || hasHora;
        let chosen: typeof slots;
        if (distinctDays.size > 1) {
          // ABANICO POR DÍA (hasta 2 por día, 8 en total): el paciente ve varias FECHAS. Antes
          // tomábamos las 6 más cercanas y se apelotonaban en 1-2 días (caso David). Si un día tiene
          // mañana Y tarde y no se pidió franja, tomamos 1 de cada una para no esconder la tarde.
          const porDia = new Map<string, typeof slots>();
          for (const s of slots) {
            const d = dayOf(s.start);
            const arr = porDia.get(d);
            if (arr) arr.push(s);
            else porDia.set(d, [s]);
          }
          chosen = [];
          for (const daySlots of porDia.values()) {
            const m = daySlots.find((s) => hourChile(s.start) < 14);
            const t = daySlots.find((s) => hourChile(s.start) >= 14);
            const pick = !tramoActivo && m && t ? [m, t] : daySlots.slice(0, 2);
            for (const s of pick) {
              if (chosen.length >= 8) break;
              chosen.push(s);
            }
            if (chosen.length >= 8) break;
          }
          chosen.sort((a, b) => a.start.localeCompare(b.start));
        } else {
          // UN SOLO DÍA: si tiene horas en la MAÑANA y en la TARDE y no se pidió franja, REPARTIMOS
          // (no solo las 6 más tempranas, que eran todas de mañana). Así el modelo SIEMPRE ve la tarde.
          const manana = slots.filter((s) => hourChile(s.start) < 14);
          const tarde = slots.filter((s) => hourChile(s.start) >= 14);
          if (!tramoActivo && manana.length && tarde.length) {
            const nM = Math.min(3, manana.length);
            chosen = [...manana.slice(0, nM), ...tarde.slice(0, 6 - nM)].sort((a, b) => a.start.localeCompare(b.start));
          } else {
            chosen = slots.slice(0, 6);
          }
        }
        // HORA EXACTA PEDIDA ("a las 16:00"). La muestra (2 por día, 6 por día puntual) podía dejarla
        // afuera estando libre, y el modelo concluía "no tengo a las 16:00" — al segundo cliente se
        // la dieron minutos después (prueba funcional del 3-dic-2026). Si está libre, entra SIEMPRE
        // en la lista y la nota le dice al modelo que la agende sin volver a preguntar.
        const exactaDelTexto = !hasHora ? horaExactaDelTexto(ctx.lastUserText) : null;
        const llaveHora = cacheKey(ctx);
        if (exactaDelTexto) horaPedidaCache.set(llaveHora, { hhmm: exactaDelTexto, dia: diaPedido ?? null, at: Date.now() });
        const recordada = horaPedidaCache.get(llaveHora);
        const vigente =
          !exactaDelTexto && !hasHora && recordada && Date.now() - recordada.at < HORA_PEDIDA_MS && (!diaPedido || !recordada.dia || recordada.dia === diaPedido)
            ? recordada
            : null;
        const exacta = exactaDelTexto ?? vigente?.hhmm ?? null;
        const diaDeLaHora = diaPedido ?? vigente?.dia ?? null;
        let slotExacto: (typeof slots)[number] | null = null;
        if (exacta) {
          slotExacto = slots.find((x) => horaChile(x.start) === exacta && (!diaDeLaHora || dayOf(x.start) === diaDeLaHora)) ?? null;
          if (slotExacto && !chosen.some((x) => x.start === slotExacto!.start && x.professionalId === slotExacto!.professionalId)) {
            chosen = [...chosen.slice(0, Math.max(0, Math.min(chosen.length, 7))), slotExacto].sort((a, b) => a.start.localeCompare(b.start));
          }
        }
        const top = chosen.map((s) => ({ start: s.start, end: s.end, professionalId: s.professionalId, clinicId: s.clinicId, serviceId: s.serviceId }));
        const byId = putSlots(cacheKey(ctx), top);
        // Ids AUTODESCRIPTIVOS (h0409-1015 = 04-09 a las 10:15) + `cuando` legible. Para
        // agendar, pasa el id EXACTO del horario que eligió el paciente (la hora del id
        // debe coincidir con la elegida). No se exponen fecha/profesional crudos.
        const horas = [...byId.entries()].map(([id, s]) => ({ id, cuando: slotWhen.format(new Date(s.start)) }));
        // Notas OBLIGATORIAS para el modelo: la franja la define la CLÍNICA (mañana llega
        // hasta las 13:59 — el modelo descartaba un 13:15 "porque no le parecía mañana"),
        // y si se ensanchó el rango, debe decir la fecha de cada hora y no presentarlas
        // como si fueran del día pedido.
        const notas: string[] = [];
        // POSITIVIDAD (obligatoria): estas horas son REALES y disponibles AHORA. Ofrécelas TODAS con
        // entusiasmo. PROHIBIDO decir "solo tengo las 09:15" o "no hay disponibilidad" si esta lista
        // trae horas — nombra todas las que trae. Tu objetivo es ayudar a reservar, nunca cerrar puertas.
        notas.push("Estas son horas REALES disponibles: ofrécelas TODAS al paciente de forma positiva. NUNCA digas 'solo tengo una' ni 'no hay disponibilidad' si esta lista tiene horas; nombra las que aparecen.");
        if (slotExacto) {
          const idExacto = [...byId.entries()].find(([, x]) => x.start === slotExacto!.start && x.professionalId === slotExacto!.professionalId)?.[0];
          if (idExacto) notas.push(`La hora EXACTA que pidió el paciente (${slotWhen.format(new Date(slotExacto.start))}) ESTÁ LIBRE: id ${idExacto}. Si el paciente ya la eligió, agéndala directamente con createAppointment (no le repitas la lista ni le vuelvas a preguntar).`);
        } else if (exacta) {
          notas.push(`La hora exacta que pidió el paciente (${exacta}) NO está libre${diaPedido ? " ese día" : ""}. Díselo en una frase y ofrécele las más cercanas de esta lista.`);
        }
        // DOBLE FRANJA: si la lista incluye mañana Y tarde, decírselo explícitamente para que el
        // modelo no afirme que falta una franja (nunca más "no hay tarde" teniendo tarde en la lista).
        if (chosen.some((s) => hourChile(s.start) < 14) && chosen.some((s) => hourChile(s.start) >= 14)) {
          notas.push("Estas horas incluyen opciones de MAÑANA y de TARDE: ofrece AMBAS franjas; NUNCA digas que no hay en una de ellas.");
        }
        // FRESCURA (caso Víctor, 2-nov): las horas NO quedan reservadas al ofrecerlas; se las puede
        // llevar otra persona mientras el paciente decide. Si el paciente se demora o pregunta otra
        // cosa entremedio, el modelo re-ofrecía de MEMORIA una hora ya vencida y luego, al confirmar,
        // tenía que desdecirse ("ya no está disponible"). Regla: ofrecer SOLO las horas de ESTA lista
        // (la más reciente) y, si pasó un rato, volver a llamar getAvailability ANTES de confirmar.
        notas.push("IMPORTANTE: estas horas NO quedan reservadas; otra persona puede tomarlas mientras el paciente decide. Ofrece SOLO las horas de ESTA lista (la más reciente que consultaste). Si ya habías ofrecido horas en un mensaje anterior, o el paciente se demoró o preguntó otra cosa entremedio, vuelve a llamar getAvailability ANTES de confirmar y NO repitas horas de un mensaje anterior sin reconsultar.");
        if (pinnedProfId) notas.push("REAGENDAMIENTO: estas horas son del MISMO profesional que ya atiende al paciente (su cita actual). Ofrécele SOLO estas y agéndala con ese profesional; NO le ofrezcas ni le agendes con otro. Si ninguna de estas horas le acomoda, discúlpate con calidez y usa derivarReagendamiento (libera su hora actual y deriva al equipo para reagendarlo con su mismo profesional).");
        if (diaPedido && !diaPedidoSinCupos) {
          notas.push(franjaRelajadaEnDia
            ? `El día que pidió el paciente (${fmtDia(diaPedido)}) no tiene horas en la franja/hora exacta que pidió, pero SÍ tiene estas otras horas ESE MISMO día: ofrécelas diciendo la hora exacta.`
            : `Estas horas son del día que pidió el paciente (${fmtDia(diaPedido)}): ofrécelas TODAS indicando la hora exacta de cada una.`);
        }
        if (diaPedidoSinCupos) {
          notas.push(`IMPORTANTE: el día que pidió el paciente (${fmtDia(diaPedido!)}) NO tiene horas disponibles. Díselo con calidez y claridad, y ofrécele ESTAS, que son las más cercanas CON cupo — di la FECHA y la hora exactas de cada una. NO presentes ninguna como si fuera del día que pidió, ni insistas con ese día.`);
        }
        // MES / FECHA LEJANA (p.ej. "en enero", "después del 5 de febrero"): el paciente pidió un
        // período más adelante y SÍ hay horas. Caso Ricardo: el bot negaba enero sin mirarlo. Estas
        // horas son reales de ese período → ofrecerlas, JAMÁS decir "no hay en ese mes".
        if (ancla && !diaExacto) {
          notas.push(`El paciente pidió un MES/fecha más adelante (desde ${fmtDia(ancla)}): estas son las PRIMERAS horas REALES disponibles de ese período. Ofrécelas indicando la FECHA exacta de cada una. PROHIBIDO decir que no hay disponibilidad en ese mes.`);
        }
        if (hasHora && !tramoRelajado && !diaPedido) {
          const cond = minHora != null && maxHora != null ? `entre las ${minHora}:00 y las ${maxHora}:00` : minHora != null ? `desde las ${minHora}:00 en adelante` : `antes de las ${maxHora}:00`;
          notas.push(`Estas horas cumplen lo que pidió el paciente (${cond}): ofrécelas indicando la fecha y hora exactas.`);
        }
        if (diaRelajado) {
          notas.push("No había cupos en los días que pediste; estas son las próximas horas REALES disponibles (de OTROS días): di la FECHA y HORA exactas de cada una y ofrécelas.");
        } else if (tramoRelajado) {
          notas.push("No había cupos exactamente en el horario que pidió, así que estas son las próximas horas REALES disponibles (otro horario u otros días): di la FECHA y HORA exactas de cada una y ofrécelas con una alternativa positiva.");
        } else if (franjaEf && !hasHora) {
          notas.push(
            franjaEf === "manana"
              ? "TODOS estos horarios SON de la franja MAÑANA según la política de la clínica (09:00–13:59): ofrécelos como horarios de mañana aunque alguno te parezca tarde (ej. 13:15 ES mañana)."
              : "TODOS estos horarios SON de la franja TARDE según la política de la clínica (desde las 14:00): ofrécelos como horarios de tarde.",
          );
        }
        if (wantWD && !diaRelajado) {
          notas.push("Estas horas SON de los días de la semana que pidió el paciente (ya resueltos a su fecha real): ofrécelas indicando la fecha exacta de cada una.");
        }
        if (ensanchado && !tramoRelajado && !diaRelajado && !wantWD) {
          notas.push(`OJO: no había cupos entre ${from} y ${to}; estas horas son de DÍAS SIGUIENTES — di la fecha exacta de cada una.`);
        }
        return { nota: notas.join(" "), horas };
      },
    },
    {
      name: "createAppointment",
      description:
        "Agenda una cita. Pasa en `slotId` el `id` del horario que eligió el paciente en getAvailability. El id codifica día y hora (h0409-1015 = día 04-09 a las 10:15): VERIFICA que la hora del id coincida EXACTAMENTE con la hora que pidió el paciente. NO inventes ni reconstruyas fecha, hora ni profesional. NUNCA pidas el teléfono al paciente: ya se usa automáticamente el número del chat.",
      inputSchema: z.object({
        slotId: z.string().describe("El `id` del slot elegido tal como lo dio getAvailability (ej. h0409-1015; su hora DEBE coincidir con la que eligió el paciente)"),
        notes: z.string().optional(),
        telefono: z.string().min(7).max(20).optional().describe("SOLO si el contacto no tiene teléfono registrado (canales como Instagram): el número que dio el paciente; se guarda y se usa para la cita"),
        esCitaAdicional: z
          .boolean()
          .optional()
          .describe("SOLO true si el paciente pide una cita ADICIONAL además de la que YA tiene (no mover la existente). Si está REAGENDANDO su hora (cambiarla de día/hora), NO lo pases: el sistema moverá su cita y no creará una segunda."),
        serviceCode: z
          .string()
          .optional()
          .describe("El code del servicio que eligió el paciente. Si createAppointment te preguntó qué servicio es, vuelve a llamarla con el MISMO slotId y este campo."),
      }),
      async execute(ctx, input: any) {
        const s = services(ctx);
        const convId = cacheKey(ctx);
        // GUARDIA: si ya se agendó una cita en esta conversación hace poco, un REINTENTO de la
        // MISMA hora devuelve la ya creada (el modelo a veces reintenta). Una hora DISTINTA ya no se
        // bloquea acá: es un reagendamiento, y lo resuelve la guardia persistente de más abajo
        // MOVIENDO la cita que tiene (nunca creando una segunda). Antes esta guardia contestaba
        // "ya tienes una reservada" a todo, y reagendar en la misma conversación era imposible: el
        // bot terminaba diciendo "no se pudo crear otra" (prueba funcional del 3-dic-2026).
        const priorEntry = bookedCache.get(convId);
        const prior = priorEntry && Date.now() - priorEntry.at < BOOKING_LOCK_MS ? priorEntry : null;
        const contact = await s.contactInfo();
        let phone = contact.phone;
        // Canales SIN número propio (Instagram/Messenger): si el modelo trae el teléfono
        // que dio el paciente, se guarda en el contacto y se usa para la cita (caso
        // Meibel: el número quedaba en el chat pero nadie podía persistirlo).
        if (!phone && input.telefono) {
          const saved = await s.updateContactFields({ phone: String(input.telefono) });
          if (saved.phone) phone = saved.phone;
          else if (saved.error) return { error: saved.error };
        }
        if (!phone) {
          return { error: "El contacto no tiene teléfono registrado. Pídele su número al paciente y vuelve a llamar createAppointment pasándolo en el campo `telefono` (o guárdalo antes con updateContactFields.phone)." };
        }
        // El id corto se resuelve al slot real cacheado → fecha/profesional exactos.
        let slot = getSlot(convId, String(input.slotId ?? ""));
        if (!slot) {
          // AMBIGÜEDAD DE DÍA (caso Tatiana, 7-nov): la lista ofreció esa MISMA hora en varios días
          // (p.ej. miércoles, jueves y viernes a las 15:15) y el modelo mandó la hora sin fijar el
          // día → getSlot da null. NO es "no disponible". Se resuelve con el día que nombró el
          // paciente en su mensaje (weekday o número); si queda único, se agenda; si no, se PREGUNTA
          // el día — jamás se le dice al paciente que la hora no está.
          const sameHour = slotsSameHour(convId, String(input.slotId ?? ""));
          if (sameHour.length > 1) {
            const t = (ctx.lastUserText ?? "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
            const WD: Record<string, number> = { domingo: 0, lunes: 1, martes: 2, miercoles: 3, jueves: 4, viernes: 5, sabado: 6 };
            const WDSHORT: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
            const wdOf = (iso: string) => WDSHORT[new Intl.DateTimeFormat("en-US", { timeZone: "America/Santiago", weekday: "short" }).format(new Date(iso))] ?? -1;
            const domOf = (iso: string) => Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", day: "2-digit" }).format(new Date(iso)));
            const wantWd = Object.entries(WD).filter(([n]) => new RegExp(`\\b${n}s?\\b`).test(t)).map(([, v]) => v);
            const domM = t.match(/(?<!:)\b(\d{1,2})\b(?!\s*[:.]\d)/); // número de día pelado (no la hora "15:15")
            const wantDom = domM ? Number(domM[1]) : null;
            let narrowed = sameHour;
            if (wantWd.length) { const n2 = narrowed.filter((sl) => wantWd.includes(wdOf(sl.start))); if (n2.length) narrowed = n2; }
            if (wantDom && wantDom >= 1 && wantDom <= 31) { const n2 = narrowed.filter((sl) => domOf(sl.start) === wantDom); if (n2.length) narrowed = n2; }
            if (narrowed.length === 1) {
              slot = narrowed[0];
            } else {
              return {
                needsDayClarification: true,
                nota: `El paciente eligió una hora que la lista ofreció en VARIOS días (${sameHour.map((sl) => slotWhen.format(new Date(sl.start))).join("; ")}). NO le digas que la hora no está disponible: pregúntale CUÁL de esos días quiere y agéndalo con el id EXACTO de ese día.`,
              };
            }
          }
        }
        if (!slot) {
          // La lista venció (TTL) o el id no calza. Es el caso Víctor: el paciente confirma una hora
          // que se ofreció hace rato y que ya pudo tomarse otra persona. NO afirmes que esa hora sigue
          // libre: discúlpate por ESA hora puntual, reconsulta y ofrece SOLO las horas nuevas.
          return {
            slotExpired: true,
            error:
              "No pude confirmar esa hora exacta (la lista pudo vencer o pudo tomarla otra persona). Discúlpate BREVEMENTE SOLO por esa hora puntual, vuelve a llamar getAvailability y ofrécele ÚNICAMENTE las horas nuevas que devuelva. NO repitas ni confirmes las horas de un mensaje anterior sin reconsultar.",
          };
        }
        // GUARDA DE DÍA DURA (caso Claudio, 16-nov-2026): el id que manda el modelo puede caer en
        // OTRO día a la MISMA hora. La lista que VE el modelo trae cupos de días que el paciente NO
        // pidió (incluso HOY, de un getAvailability intermedio); Claudio dijo "lunes 23 18:15" y el
        // bot agendó HOY 18:15 (con otro profesional) porque getSlot resolvió el id DIRECTO, saltándose
        // la desambiguación por día (que solo corre cuando getSlot da null). Regla: si el paciente
        // nombró un DÍA concreto y el slot resuelto cae en OTRO día, JAMÁS se agenda el día equivocado:
        // se busca ese MISMO horario en el día pedido y, si no queda inequívoco, se PREGUNTA (reconsulta).
        const pedidoDia = diaDelMesPedido(ctx.lastUserText);
        if (pedidoDia) {
          const domCl = (iso: string) => Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", day: "2-digit" }).format(new Date(iso)));
          const mesCl = (iso: string) => Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", month: "2-digit" }).format(new Date(iso))) - 1;
          const diaEquivocado = domCl(slot.start) !== pedidoDia.day || (pedidoDia.month != null && mesCl(slot.start) !== pedidoDia.month);
          if (diaEquivocado) {
            const enElDiaPedido = slotsSameHour(convId, String(input.slotId ?? "")).filter(
              (sl) => domCl(sl.start) === pedidoDia.day && (pedidoDia.month == null || mesCl(sl.start) === pedidoDia.month),
            );
            if (enElDiaPedido.length === 1) {
              slot = enElDiaPedido[0];
            } else {
              return {
                needsDayClarification: true,
                nota: `El paciente pidió el día ${pedidoDia.day}${pedidoDia.month != null ? ` del mes ${pedidoDia.month + 1}` : ""}, pero el horario que se iba a agendar cae en OTRO día (${slotWhen.format(new Date(slot.start))}). NO agendes ese día. Vuelve a llamar getAvailability para el día EXACTO que pidió el paciente y ofrécele SOLO ese día; si de verdad ese día no tiene esa hora, díselo con calidez y ofrécele lo más cercano con cupo. Jamás confirmes un día distinto al que pidió.`,
              };
            }
          }
        }
        if (prior && new Date(prior.appt.start).getTime() === new Date(slot.start).getTime() && (!prior.appt.professionalId || prior.appt.professionalId === slot.professionalId)) {
          return {
            ok: true,
            alreadyBooked: true,
            appointment: prior.appt,
            message: `Ya quedó agendada la cita para ${prior.cuando}. No se creó otra. Confírmasela al paciente tal cual.`,
          };
        }
        // GUARDIA PERSISTENTE anti doble-agendamiento (sobrevive reinicios del worker y
        // ventanas largas, al revés que bookedCache que es memoria por 3 min). Consulta las
        // citas REALES del paciente en el proveedor y, si YA tiene una cita ACTIVA:
        //   • MISMA hora y mismo profesional → es un reintento → se devuelve la existente.
        //   • el paciente está REAGENDANDO (no pidió una cita adicional) → se MUEVE su cita
        //     existente al nuevo cupo, NO se crea una segunda. "Reagendar" aquí = getAvailability +
        //     createAppointment (no hay tool aparte).
        // Antes el "mover" solo aplicaba cuando el nuevo cupo caía el MISMO día: un cambio a otra
        // semana (caso Rubén: 30-oct 16:45 → 9-nov) NO lo reconocía, creaba una 2ª cita y dejaba la
        // vieja viva ocupando el bloque. Ahora mueve la cita del MISMO profesional en CUALQUIER día
        // cuando es inequívoca (una sola con ese profesional). Si hay varias con ese profesional
        // (teléfono familiar / paciente con varias citas), se mantiene el criterio conservador del
        // MISMO día para no mover la equivocada. `esCitaAdicional` (lo pone el agente solo cuando el
        // paciente pide una hora ADEMÁS de la que tiene) salta el "mover" y crea una nueva.
        const chileDay = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
        try {
          const targetDay = chileDay(slot.start);
          const targetMs = new Date(slot.start).getTime();
          const active = ((await s.scheduling.getPatientAppointments(phone)) ?? []).filter(
            (a) => a.status === "pending" || a.status === "confirmed",
          );
          // Reintento exacto: ya tiene ESTA misma hora con el mismo profesional → devolver la existente.
          const sameExact = active.find(
            (a) => a.professionalId === slot.professionalId && Math.abs(new Date(a.start).getTime() - targetMs) < 60000,
          );
          if (sameExact) {
            const cuandoEx = slotWhen.format(new Date(sameExact.start));
            bookedCache.set(convId, { appt: sameExact, cuando: cuandoEx, at: Date.now() });
            return { ok: true, alreadyBooked: true, appointment: sameExact, cuando: cuandoEx, message: `El paciente ya tenía ESTA misma cita: ${cuandoEx}. No se creó otra; confírmasela tal cual.` };
          }
          // REAGENDAMIENTO = MISMO PROFESIONAL (blindaje en código, no solo prompt). Si el paciente
          // tiene cita(s) activa(s) FUTURA(S) y NO pidió una ADICIONAL, está reagendando: la hora nueva
          // DEBE ser con el MISMO profesional. Si el slot elegido es de OTRO (p.ej. getAvailability le
          // ofreció a Pabst a un paciente de la Dra. Vargas), NO se agenda con el equivocado ni se crea
          // una 2ª cita: se devuelve para ofrecer horas del profesional correcto o derivar a una persona.
          const futuras = active.filter((a) => new Date(a.start).getTime() > Date.now() - 60000 && a.professionalId);
          if (!input.esCitaAdicional && futuras.length && !futuras.some((a) => a.professionalId === slot.professionalId)) {
            return {
              wrongProfessional: true,
              professionalId: futuras[0].professionalId,
              nota: "El paciente está REAGENDANDO y esta hora es de OTRO profesional, distinto al de su cita actual. NO agendes con otro profesional. Vuelve a llamar getAvailability pasando professionalId = el MISMO profesional de su cita (el que te dio getPatientAppointments) y ofrécele SOLO esas horas. Si ese profesional no tiene horas que le acomoden, discúlpate con calidez y usa derivarReagendamiento (libera su hora actual y deriva al equipo para reagendarlo con su mismo profesional). SOLO si el paciente pidió explícitamente una cita ADICIONAL con otro profesional, vuelve a llamar createAppointment con esCitaAdicional:true.",
            };
          }
          // ¿Cita a MOVER? Solo si NO es una cita adicional explícita.
          const sameProf = active.filter((a) => a.professionalId === slot.professionalId);
          const toMove = input.esCitaAdicional
            ? undefined
            : sameProf.length === 1
              ? sameProf[0] // inequívoco → mover aunque sea otro día (reagendamiento, caso Rubén)
              : sameProf.find((a) => chileDay(a.start) === targetDay); // varias → conservador: solo el mismo día
          if (toMove) {
            // La hora nueva conserva la MISMA duración que la cita ORIGINAL (60→60, 15→15), sin importar
            // la duración del slot ni lo que el modelo haya pasado: se calcula desde la cita que se mueve.
            // Si por alguna razón el fin no es válido, se cae al defecto de 30 min (comportamiento previo).
            const sMs = new Date(toMove.start).getTime();
            const eMs = new Date(toMove.end).getTime();
            const origDurMin = Number.isFinite(sMs) && Number.isFinite(eMs) && eMs > sMs ? Math.round((eMs - sMs) / 60000) : 30;
            const endMove = new Date(targetMs + origDurMin * 60000).toISOString();
            const moved = await s.scheduling.updateAppointment(toMove.id, { start: slot.start, end: endMove });
            const cuandoMove = slotWhen.format(new Date(slot.start));
            bookedCache.set(convId, { appt: moved, cuando: cuandoMove, at: Date.now() });
            await s.recordAppointment(moved);
            return { ok: true, rescheduled: true, appointment: moved, cuando: cuandoMove, message: `Se MOVIÓ la cita del paciente a ${cuandoMove} (NO se creó una segunda: se reagendó la que ya tenía con ese profesional). Confírmale EXACTAMENTE "${cuandoMove}".` };
          }
        } catch {
          // Si el proveedor no responde la consulta/cambio, seguimos al flujo de creación normal:
          // preferimos agendar a bloquear por un bache de red. SALVO que en esta misma conversación
          // ya se haya agendado otra hora: ahí crear sería dejarle DOS citas al paciente.
          if (prior && !input.esCitaAdicional) {
            return { error: "No pude mover la hora que el paciente ya tiene reservada. Discúlpate en una frase y deriva a una persona con transferToHuman para que haga el cambio." };
          }
        }
        // EL SERVICIO QUE DIJO EL PACIENTE, en la misma llamada. Ronda 5 de la prueba funcional
        // (3-dic-2026): tras preguntarle el servicio, el modelo volvía a llamar con la misma hora y
        // SIN decir cuál, y recibía de nuevo "¿qué servicio?" (seis turnos para una cita).
        if (input.serviceCode && s.scheduling.kind === "native" && typeof s.listServices === "function") {
          const catalogo = (await s.listServices().catch(() => [])).filter((c) => c.durationMin > 0);
          if (catalogo.length) {
            const real = resolverServicio(catalogo, String(input.serviceCode));
            if (!real) {
              return {
                servicioNoExiste: true,
                pedido: String(input.serviceCode),
                servicios: catalogo.slice(0, 12).map((c) => ({ code: c.code, nombre: c.name })),
                nota: `"${input.serviceCode}" NO es un servicio de este negocio. Usa el code de uno de esta lista; si el paciente pidió algo que no está, díselo y ofrécele los que sí hay.`,
              };
            }
            Object.assign(slot, { serviceId: real.code, end: new Date(new Date(slot.start).getTime() + real.durationMin * 60000).toISOString() });
          }
        }
        // EL SERVICIO DE LA CITA (agenda nativa; las externas traen el suyo). 23 de 24 citas de la
        // prueba funcional del 3-dic-2026 quedaron SIN servicio aunque el cliente lo había dicho: el
        // dueño no sabía qué se agendó, y una "mantención" de 120 min ocupaba los 30 por defecto.
        // Con un solo servicio, es ese. Con varios de DISTINTA duración, no se adivina: se pregunta.
        if (!slot.serviceId && s.scheduling.kind === "native") {
          const catalogo = typeof s.listServices === "function" ? await s.listServices().catch(() => []) : [];
          const conDuracion = catalogo.filter((c) => c.durationMin > 0);
          if (conDuracion.length === 1) {
            const unico = conDuracion[0]!;
            Object.assign(slot, { serviceId: unico.code, end: new Date(new Date(slot.start).getTime() + unico.durationMin * 60000).toISOString() });
          } else if (new Set(conDuracion.map((c) => c.durationMin)).size > 1) {
            // La hora que eligió queda recordada: al volver a consultar con el servicio, entra en la lista.
            horaPedidaCache.set(convId, { hhmm: horaChile(slot.start), dia: diaChile(slot.start), at: Date.now() });
            return {
              preguntarServicio: true,
              servicios: conDuracion.slice(0, 12).map((c) => ({ code: c.code, nombre: c.name, duracionMin: c.durationMin })),
              nota: "Antes de agendar necesito saber QUÉ servicio es: cambia cuánto dura la cita. Si el paciente ya lo dijo, vuelve a llamar createAppointment con el MISMO slotId y serviceCode = el code de ese servicio (no hace falta volver a consultar horas). Si no lo dijo, pregúntale en UNA frase cuál de estos servicios quiere.",
            };
          }
        }
        const end = slot.end ?? new Date(new Date(slot.start).getTime() + 30 * 60000).toISOString();
        // Firma de origen en el comentario de la cita: siempre se sabe qué agente agendó.
        // Sin duplicar "Agente" si el nombre del agente ya lo incluye.
        const nombreAgente = ctx.agentName ?? "IA";
        const firma = `Agendado por ${ctx.brandName ?? "TuBot"} · ${/^agente\b/i.test(nombreAgente) ? nombreAgente : `Agente ${nombreAgente}`}`;
        const notes = input.notes ? `${firma}. ${input.notes}` : firma;
        let appt: SchedAppointment;
        try {
          appt = await s.scheduling.createAppointment({
            clinicId: slot.clinicId,
            professionalId: slot.professionalId,
            serviceId: slot.serviceId,
            patient: {
              firstName: contact.firstName ?? "Paciente",
              lastName: contact.lastName ?? undefined,
              phone,
            },
            start: slot.start,
            end,
            notes,
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          // 409 slot_taken: la hora se ocupó (por otro canal o por una reserva previa). La agenda
          // nativa lo dice con otras palabras ("doble reserva evitada", "ya no está disponible"):
          // sin reconocerlas, el error llegaba CRUDO al modelo y el cliente leía un mensaje técnico.
          if (HORA_OCUPADA.test(msg)) {
            return { error: "Esa hora ya está ocupada. Llama de nuevo a getAvailability y ofrécele al paciente otro horario disponible; no repitas el mismo." };
          }
          throw e;
        }
        const cuando = slotWhen.format(new Date(slot.start));
        // La reserva DEFINITIVA es `recordAppointment`: en la agenda nativa ahí se toma el candado
        // del profesional y se mira por última vez si la hora sigue libre. Si otra persona la tomó
        // entre la consulta y este momento, NO se confirma nada.
        try {
          await s.recordAppointment(appt);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (HORA_OCUPADA.test(msg)) {
            return { error: "Esa hora la acaba de tomar otra persona. Discúlpate en una frase, vuelve a llamar getAvailability y ofrécele las horas libres; no repitas la misma." };
          }
          throw e;
        }
        bookedCache.set(convId, { appt, cuando, at: Date.now() });
        horaPedidaCache.delete(convId);
        if (horaPedidaCache.size > 1000) for (const [k, v] of horaPedidaCache) if (Date.now() - v.at > HORA_PEDIDA_MS) horaPedidaCache.delete(k);
        if (bookedCache.size > 1000) for (const [k, v] of bookedCache) if (Date.now() - v.at > BOOKING_LOCK_MS) bookedCache.delete(k);
        // `cuando` legible de la cita REAL: el modelo debe confirmar ESTA fecha/hora
        // textual (hubo casos donde anunciaba una fecha distinta a la agendada).
        return { ok: true, cuando, message: `Cita creada para ${cuando}. Confirma al paciente EXACTAMENTE esta fecha y hora (copia "${cuando}" tal cual); si no coincide con lo que pidió, discúlpate y corrige.`, appointment: appt };
      },
    },
    {
      name: "confirmAppointment",
      description:
        "Deja CONFIRMADA en la agenda la próxima cita del paciente cuando confirma su asistencia ('sí voy', 'confirmo', 'ahí estaré'). Sin parámetros confirma su cita próxima (lo normal). Si NO confirma sino que quiere cambiarla, NO uses esto: usa getAvailability + createAppointment para reagendar.",
      inputSchema: z.object({
        appointmentId: z.string().optional().describe("Id externo de la cita. Normalmente NO hace falta: sin él se confirma la próxima cita del paciente."),
      }),
      async execute(ctx, input: { appointmentId?: string }) {
        const s = services(ctx);
        const contact = await s.contactInfo();
        if (!contact.phone) return { error: "No tengo el teléfono del paciente, no puedo ubicar su cita." };
        const now = Date.now();
        let targetId = input.appointmentId;
        // §7.3 — las citas del paciente se leen SIEMPRE, también cuando el id viene dado:
        // ese id lo propone el modelo y la conversación puede influirlo ("confirma la cita
        // 12345"). Sin comprobarlo, se confirmaba en la agenda de la clínica una cita que
        // podía ser de OTRO paciente.
        const appts = await s
          .listContactAppointments()
          .catch(() => [] as Awaited<ReturnType<ToolServices["listContactAppointments"]>>);
        if (targetId) {
          const propia = appts.find((a) => String(a.id) === String(targetId));
          if (!propia) {
            return { error: "Esa cita no está a nombre de este paciente. Usa getPatientAppointments para ver sus citas y confirma la que corresponda (o llama a confirmAppointment sin id para su próxima cita)." };
          }
          if (String(propia.status).toLowerCase() === "confirmed") {
            return { ok: true, alreadyConfirmed: true, cuando: slotWhen.format(new Date(propia.start)), message: `Su cita del ${slotWhen.format(new Date(propia.start))} ya estaba confirmada. Agradécele y cierra con calidez.` };
          }
        } else {
          // Sin id: la próxima cita ACTIVA desde la PROYECCIÓN LOCAL (incluye rescheduled).
          const upcoming = appts
            .filter((a) => ["pending", "confirmed", "rescheduled"].includes(String(a.status).toLowerCase()) && new Date(a.start).getTime() >= now)
            .sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
          const target = upcoming[0] ?? null;
          if (!target) return { error: "No encuentro una cita próxima a nombre del paciente. Pregúntale si quiere que agenden una." };
          targetId = target.id;
          if (String(target.status).toLowerCase() === "confirmed") {
            return { ok: true, alreadyConfirmed: true, cuando: slotWhen.format(new Date(target.start)), message: `Su cita del ${slotWhen.format(new Date(target.start))} ya estaba confirmada. Agradécele y cierra con calidez.` };
          }
        }
        let appt: SchedAppointment;
        try {
          appt = await s.scheduling.confirmAppointment(String(targetId));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return { error: `No pude confirmar la cita en la agenda (${msg.slice(0, 80)}). Discúlpate y dile que el equipo lo confirmará a la brevedad.` };
        }
        await s.recordAppointment(appt).catch(() => undefined);
        const cuando = slotWhen.format(new Date(appt.start));
        return { ok: true, cuando, appointment: appt, message: `Cita CONFIRMADA para ${cuando}. Confírmaselo al paciente con esa fecha/hora exacta y cierra con calidez (p. ej. "¡listo, te esperamos!").` };
      },
    },
    {
      name: "getPatientAppointments",
      description:
        "Lista las citas del paciente (id, fecha, profesional, servicio, estado, duración) desde la agenda. Úsala SIEMPRE al REAGENDAR/confirmar/no-show/recaptura ANTES que nada: te dice con QUÉ profesional, servicio y duración tenía su hora, para reagendar con el MISMO profesional y la MISMA duración. No pide parámetros.",
      inputSchema: z.object({}),
      async execute(ctx) {
        const s = services(ctx);
        const appts = await s.listContactAppointments().catch(() => [] as Awaited<ReturnType<ToolServices["listContactAppointments"]>>);
        if (!appts.length) {
          return { citas: [], message: "El paciente no tiene citas en la agenda. Si pide confirmar o reagendar y no aparece ninguna cita, deriva a una persona con transferToHuman (nota breve)." };
        }
        const now = Date.now();
        // Más reciente primero: la cita de referencia para reagendar es la última.
        const ordered = [...appts].sort((a, b) => new Date(b.start).getTime() - new Date(a.start).getTime());
        const citas = ordered.map((a) => ({
          id: a.id,
          cuando: slotWhen.format(new Date(a.start)),
          estado: a.status,
          profesional: a.professionalName ?? a.professionalId ?? null,
          profesionalId: a.professionalId ?? null,
          servicio: a.serviceName ?? a.serviceId ?? null,
          servicioId: a.serviceId ?? null,
          duracionMin: a.durationMin,
          proxima: new Date(a.start).getTime() >= now,
        }));
        return {
          citas,
          message:
            "Para REAGENDAR: usa SIEMPRE el MISMO profesionalId y la MISMA duracionMin de su cita al llamar getAvailability (nunca otro profesional). Si getAvailability no devuelve cupos con su profesional (p. ej. su doctor no agenda por este medio), NO ofrezcas otro: deriva a una persona con transferToHuman. Cuando elija la hora nueva, agéndala con createAppointment: eso MUEVE la cita que ya tiene (no crea una segunda ni hay que cancelar antes). No le digas que no puedes moverla: muévela.",
        };
      },
    },
    {
      name: "getLeadStatuses",
      description: "Lista las ETAPAS válidas del lead configuradas por la cuenta (code + nombre). Úsala antes de updateLeadStatus para usar el code exacto; nunca inventes códigos.",
      inputSchema: z.object({}),
      async execute(ctx) {
        return services(ctx).listLeadStatuses();
      },
    },
    {
      name: "updateLeadStatus",
      description: "Actualiza la ETAPA del lead de esta conversación. Usa un code EXACTO de getLeadStatuses (no inventes). Cambia la etapa según el avance real (interés, agendó, cerró, se enfrió).",
      inputSchema: z.object({ statusCode: z.string() }),
      async execute(ctx, input: { statusCode: string }) {
        try {
          await services(ctx).updateLeadStatus(input.statusCode);
          return { ok: true };
        } catch (e) {
          // El modelo suele inventar el código ("interes"): se le devuelven los
          // válidos para que se corrija solo en vez de fallar en silencio.
          const valid = await services(ctx).listLeadStatuses().catch(() => []);
          const codes = Array.isArray(valid) ? valid.map((s: any) => s?.code).filter(Boolean).join(", ") : "";
          return { error: `Código "${input.statusCode}" inválido. Usa EXACTAMENTE uno de estos: ${codes || "(llama a getLeadStatuses)"}` };
        }
      },
    },
    {
      name: "addTag",
      description: "Agrega una etiqueta a la conversación/contacto (p.ej. implantes, urgencia, financiamiento).",
      inputSchema: z.object({ tag: z.string() }),
      async execute(ctx, input: { tag: string }) {
        await services(ctx).addTag(input.tag);
        return { ok: true };
      },
    },
    {
      name: "searchKnowledgeBase",
      description:
        "Busca en la base de conocimiento de la clínica (FAQ, convenios, formas de pago, indicaciones). Úsala antes de responder dudas de información.",
      inputSchema: z.object({ query: z.string() }),
      async execute(ctx, input: { query: string }) {
        const results = await services(ctx).searchKnowledge(input.query);
        return results.length ? results : { info: "Sin resultados; reconoce que no tienes esa información y ofrece contacto humano" };
      },
    },
    {
      name: "transferToAgent",
      description:
        "Transfiere la conversación a otro agente especializado (por slug, p.ej. agendamiento, implantes). Úsala cuando el tema salga de tu ámbito.",
      inputSchema: z.object({ agentSlug: z.string(), reason: z.string().optional() }),
      async execute(_ctx, input: { agentSlug: string }) {
        // El orquestador captura esta llamada y ejecuta la transferencia real.
        return { ok: true, transferTo: input.agentSlug };
      },
    },
    {
      name: "transferToHuman",
      description:
        "Escala la conversación a una persona del equipo (urgencia, frustración, solicitud expresa o tema fuera de tu autorización). La IA deja de responder.",
      inputSchema: z.object({ reason: z.string() }),
      async execute(ctx, input: { reason: string }) {
        await services(ctx).requestHumanHandoff(input.reason);
        return { ok: true, message: "Conversación escalada al equipo humano" };
      },
    },
    {
      name: "cancelarCita",
      description:
        "CANCELA la hora futura del paciente cuando él lo pide y NO quiere otra fecha ('cancélala', 'ya no voy a ir', 'anúlala', 'no la necesito'). Si quiere OTRO día u hora, NO canceles: reagenda con getAvailability + createAppointment. Si tiene más de una hora futura, primero pregúntale cuál y pasa su id (de getPatientAppointments). Nunca canceles sin que el paciente lo haya pedido de forma explícita. Después confírmale qué hora quedó cancelada y que puede volver a agendar cuando quiera.",
      inputSchema: z.object({
        appointmentId: z.string().optional().describe("Id de la cita a cancelar (de getPatientAppointments). Hace falta solo si tiene más de una hora futura."),
      }),
      async execute(ctx, input: { appointmentId?: string }) {
        const s = services(ctx);
        const contact = await s.contactInfo();
        if (!contact.phone) return { error: "No tengo el teléfono del paciente, no puedo ubicar su cita. Deriva a una persona con transferToHuman." };
        const ahora = Date.now();
        const futuras = ((await s.scheduling.getPatientAppointments(contact.phone).catch(() => [])) ?? []).filter(
          (a) => (a.status === "pending" || a.status === "confirmed") && new Date(a.start).getTime() > ahora,
        );
        if (!futuras.length) return { citas: [], message: "El paciente no tiene horas futuras para cancelar. Díselo con calidez y pregúntale si quiere agendar una." };
        // El id lo propone el modelo: se acepta SOLO si es una cita de ESTE paciente (no se puede
        // cancelar la hora de otro por un id escrito en la conversación).
        const elegida = input.appointmentId ? futuras.find((a) => String(a.id) === String(input.appointmentId)) : futuras.length === 1 ? futuras[0] : undefined;
        if (!elegida) {
          return {
            preguntar: true,
            citas: futuras.map((a) => ({ id: a.id, cuando: slotWhen.format(new Date(a.start)) })),
            message: "Tiene más de una hora futura (o el id no es suyo). Pregúntale cuál quiere cancelar, mostrando estas horas, y vuelve a llamar con su id.",
          };
        }
        try {
          await s.scheduling.cancelAppointment(elegida.id, "patient_cancel");
        } catch {
          await s.requestHumanHandoff("El paciente pidió cancelar su hora y no se pudo cancelar automáticamente");
          return { ok: false, message: "No pude cancelarla en la agenda. Dile con calidez que una persona del equipo la cancelará y lo confirmará en breve." };
        }
        const cuando = slotWhen.format(new Date(elegida.start));
        await s.addInternalNote(`Cita cancelada por el paciente por WhatsApp: ${cuando}.`).catch(() => undefined);
        bookedCache.delete(cacheKey(ctx));
        return { ok: true, cancelada: cuando, message: `Listo: quedó CANCELADA la hora del ${cuando}. Confírmaselo y dile que puede volver a agendar cuando quiera.` };
      },
    },
    {
      name: "derivarReagendamiento",
      description:
        "Deriva al equipo un REAGENDAMIENTO que NO pudiste completar. Úsalo SOLO cuando el paciente quiere reagendar (no puede venir a su hora actual) y NO hay horas que le acomoden con SU MISMO profesional (getAvailability devolvió sinCupos con su profesional, o te lo dijo el paciente). LIBERA (cancela) su hora actual con motivo 'reagendar' —para que el equipo lo reagende y quede en la lista de Pendientes de reagendar— y escala a una persona. NO lo uses si todavía puedes ofrecerle una hora con su profesional, ni para dudas generales o para agendar una PRIMERA cita (para esos casos usa transferToHuman).",
      inputSchema: z.object({ motivo: z.string().optional().describe("Breve: por qué no se pudo reagendar (ej. 'sin horas con su profesional estas semanas')") }),
      async execute(ctx, input: { motivo?: string }) {
        const s = services(ctx);
        const contact = await s.contactInfo();
        let liberada: string | null = null;
        if (contact.phone) {
          try {
            const now = Date.now();
            const futuras = ((await s.scheduling.getPatientAppointments(contact.phone)) ?? []).filter(
              (a) => (a.status === "pending" || a.status === "confirmed") && new Date(a.start).getTime() > now,
            );
            // Solo si es INEQUÍVOCO (una sola hora futura activa) liberamos; con varias no adivinamos
            // cuál mover y dejamos que la persona del equipo lo resuelva (igual se deriva).
            if (futuras.length === 1) {
              await s.scheduling.cancelAppointment(futuras[0].id, "patient_reschedule");
              liberada = slotWhen.format(new Date(futuras[0].start));
            }
          } catch { /* si no se pudo liberar, igual derivamos a una persona */ }
        }
        await s.requestHumanHandoff(input.motivo?.trim() || "Reagendamiento: sin horas con su profesional; derivar para reagendar manualmente");
        return {
          ok: true,
          citaLiberada: liberada,
          message: liberada
            ? `Listo: liberé su hora (${liberada}) para reagendar y derivé el caso al equipo, que lo reagendará con su MISMO profesional. Dile al paciente con calidez que una persona lo contactará muy pronto para coordinar su nueva hora.`
            : "Derivé el reagendamiento al equipo. Dile al paciente con calidez que una persona lo contactará muy pronto para coordinar su nueva hora con su mismo profesional.",
        };
      },
    },
    {
      name: "closeConversation",
      description:
        "Cierra la conversación actual cuando el asunto quedó resuelto y no requiere más atención. Úsala solo cuando estés seguro.",
      inputSchema: z.object({}),
      async execute(ctx) {
        await services(ctx).closeConversation();
        return { ok: true, message: "Conversación cerrada" };
      },
    },
    {
      name: "assignConversation",
      description:
        "Asigna la conversación a un EQUIPO o una PERSONA del negocio (la IA deja de responder). Indica el nombre exacto del equipo o usuario.",
      inputSchema: z.object({
        target: z.string().describe("Nombre exacto del equipo o usuario al que asignar"),
        reason: z.string().optional(),
      }),
      async execute(ctx, input: { target: string; reason?: string }) {
        return services(ctx).assignConversation(input.target, input.reason);
      },
    },
    {
      name: "updateContactFields",
      description:
        "Actualiza datos del contacto (nombre, apellido, email, teléfono) cuando el cliente los proporciona explícitamente. No inventes datos. El teléfono importa en canales SIN número propio (Instagram/Messenger): guárdalo aquí apenas el paciente lo dé.",
      inputSchema: z.object({
        firstName: z.string().optional(),
        lastName: z.string().optional(),
        // El modelo a veces manda "" — se tolera y se ignora (antes reventaba con "Invalid email").
        email: z.string().email().optional().or(z.literal("")),
        phone: z.string().min(7).max(20).optional().describe("Teléfono del paciente tal como lo dio (se normaliza solo, ej. 976829853 → +56976829853)"),
      }),
      async execute(ctx, input: { firstName?: string; lastName?: string; email?: string; phone?: string }) {
        return services(ctx).updateContactFields({ ...input, email: input.email || undefined });
      },
    },
    {
      name: "triggerWorkflow",
      description:
        "Dispara un flujo de automatización del negocio por su nombre exacto (p. ej. una secuencia de seguimiento o recordatorio).",
      inputSchema: z.object({ workflowName: z.string().describe("Nombre exacto del workflow a disparar") }),
      async execute(ctx, input: { workflowName: string }) {
        return services(ctx).triggerWorkflow(input.workflowName);
      },
    },
    {
      name: "addInternalNote",
      description:
        "Agrega una NOTA INTERNA para el equipo humano en la conversación. El cliente NO la ve. Útil para dejar contexto o alertas.",
      inputSchema: z.object({ note: z.string() }),
      async execute(ctx, input: { note: string }) {
        await services(ctx).addInternalNote(input.note);
        return { ok: true, message: "Nota interna agregada" };
      },
    },
    {
      name: "buscarProductos",
      description:
        "Busca en el CATÁLOGO real del negocio (productos de la tienda o platos del menú) en lenguaje natural — encuentra aunque las palabras no estén literales. Devuelve nombre, precio, disponibilidad y enlace. Úsalo SIEMPRE para cotizar, recomendar y vender con datos vivos; nunca inventes productos ni precios. Si algo está agotado, ofrece alternativas de los resultados.",
      inputSchema: z.object({
        query: z.string().describe("lo que busca el cliente, p.ej. 'algo para el dolor de espalda' o 'pizza sin gluten'"),
        category: z.string().optional(),
        maxPrice: z.number().optional(),
        onlyAvailable: z.boolean().optional().describe("true = solo lo que está disponible ahora"),
      }),
      async execute(ctx, input: { query: string; category?: string; maxPrice?: number; onlyAvailable?: boolean }) {
        const items = await services(ctx).searchCatalog(input);
        return { items, count: items.length };
      },
    },
    {
      name: "verProducto",
      description:
        "Trae el detalle de un producto/plato por su nombre, SKU o código: precio, precio antes de descuento, descripción, variantes/modificadores, disponibilidad, stock y enlace de compra. Úsalo antes de confirmarle un precio o disponibilidad al cliente. El campo syncedAt indica cuándo se sincronizó desde la tienda: si es reciente, afirma con seguridad; si tiene varias horas, confírmalo con naturalidad ('según lo último que tengo…').",
      inputSchema: z.object({ idOrSku: z.string() }),
      async execute(ctx, input: { idOrSku: string }) {
        const item = await services(ctx).getCatalogItem(input.idOrSku);
        return item ?? { error: "No encontré ese producto en el catálogo." };
      },
    },
    {
      name: "leerWeb",
      description:
        "Lee una PÁGINA WEB por su URL y devuelve su texto legible, para ANALIZARLA — p. ej. el sitio del prospecto para entender su rubro, servicios, precios y tono, y responder/cotizar con datos reales. Úsala cuando te compartan o mencionen un sitio web. Solo LEE (no navega ni envía formularios). Si no carga, dilo y sigue sin inventar.",
      inputSchema: z.object({ url: z.string().describe("URL del sitio, p. ej. https://miclinica.cl") }),
      async execute(ctx, input: { url: string }) {
        return services(ctx).readWebPage(input.url);
      },
    },
    {
      name: "recordarMemoria",
      description:
        "Anota un HECHO DURADERO del cliente en su ficha (memoria compartida entre TODOS los agentes y conversaciones). Úsalo cuando el cliente aporte información que valga la pena recordar a futuro: su intención, necesidades, presupuesto, objeciones, plazos, datos de su negocio, o cualquier preferencia. NO lo uses para charla trivial ni para repetir lo que ya está en la ficha. Escribe cada hecho breve y en tercera persona (p. ej. 'Tiene 4 profesionales y una sucursal en Temuco'). Así otro agente (p. ej. implementación) tendrá lo que te contó a ti sin volver a preguntarlo.",
      inputSchema: z.object({
        category: z
          .enum(["intent", "need", "preference", "objection", "constraint", "timeline", "business", "other"])
          .describe("Tipo de hecho: intent, need, preference, objection, constraint, timeline, business u other"),
        content: z.string().describe("El hecho, breve y concreto, en tercera persona"),
      }),
      async execute(ctx, input: { category: string; content: string }) {
        return services(ctx).recordContactMemory(input);
      },
    },
    {
      name: "getPlanes",
      description:
        "Devuelve los planes y PRECIOS VIGENTES de TuBot: nombre, precio CLP/USD (mensual y anual), mensajes de plantilla (templateMessages), límites (contactsMonthly, aiTokensDaily), y si es prueba (isTrial + trialDays). 0 = ilimitado. Úsalo SIEMPRE antes de cotizar. " +
        "REGLA CRÍTICA — EL PLAN FREE / PRECIO 0 NO ES GRATIS PARA SIEMPRE: es una PRUEBA/DEMO de {trialDays} días (isTrial=true). SIEMPRE preséntalo como 'prueba gratuita de 7 días para que lo veas funcionando', y deja EXPLÍCITO que al terminar la prueba el cliente DEBE pasar a un plan de PAGO para seguir usándolo (no se queda gratis). Nunca lo vendas como un plan de uso permanente ni digas 'es gratis' a secas. Empujá desde el inicio hacia un plan de pago (Starter en adelante) como el destino real. " +
        "LOS CONTACTOS/MES (contactsMonthly) SON EL DATO MÁS IMPORTANTE DE CADA PLAN — más que las plantillas (no todos usan plantillas). Al presentar un plan, informá SIEMPRE y PRIMERO su cupo de contactos/mes ('incluye N contactos/mes'), luego el precio, y las plantillas solo como dato secundario. Vendé y comparás los planes por contactos/mes. aiTokensDaily es un límite TÉCNICO INTERNO — NO lo cites JAMÁS al cliente (los 'tokens' confunden). Reglas: NUNCA 'ilimitado' ni 'no lo vas a tocar' si hay cupo; si contactsMonthly viene vacío/0 NO inventes un número (decí que incluye un uso justo y ofrecé confirmarlo, y para volumen alto recomendá un plan mayor); si el volumen estimado supera el cupo, recomendá el plan que lo cubre. Excedente: pasarse del cupo NO corta el servicio, se cobran packs de +100 contactos en la próxima factura.",
      inputSchema: z.object({}),
      async execute(ctx) {
        return { plans: await services(ctx).listPlans() };
      },
    },
    {
      name: "enviarLinkDePago",
      description:
        "Genera un LINK DE PAGO por el monto EXACTO acordado con el cliente y devuelve la URL para que se la envíes en tu mensaje. Úsalo SOLO cuando el cliente confirmó lo que va a pagar y el monto. `monto` es un entero en pesos chilenos (CLP, sin decimales ni puntos). `concepto` describe el pedido (p. ej. 'Lavado frazada 2P + delivery'). Muestra SIEMPRE el monto y el concepto al enviar el link. Si devuelve un error (cobros no configurados), dile con honestidad que en un momento le confirmas el medio de pago y NO inventes un link.",
      inputSchema: z.object({
        monto: z.number().int().positive().describe("Monto EXACTO a cobrar, entero en CLP (ej: 12700)"),
        concepto: z.string().min(2).max(120).describe("Descripción del pedido/cobro"),
      }),
      async execute(ctx, input: { monto: number; concepto: string }) {
        return services(ctx).enviarLinkDePago(input);
      },
    },
    {
      name: "requestAssistedSetup",
      description:
        "Explica al CLIENTE cómo autorizarte a configurar su cuenta: debe entrar a su panel (Configuración → Datos → «Montaje asistido»), elegir el canal a configurar y darle Autorizar; ahí obtiene un CÓDIGO tipo TB-XXXX-XXXX que te debe dictar por el chat. Úsalo antes de dejarle algo configurado.",
      inputSchema: z.object({}),
      async execute() {
        return {
          ok: true,
          message:
            "Pídele al cliente que haga esto en su panel: 1) Configuración → Datos, 2) sección «Montaje asistido de TuBot», 3) elegir el canal que quiere configurar y presionar «Autorizar». Le aparecerá un código como TB-XXXX-XXXX (vence en 30 min). Pídele que te lo dicte por aquí y canjéalo con vincularMontajeCliente.",
        };
      },
    },
    {
      name: "vincularMontajeCliente",
      description:
        "Canjea el CÓDIGO que el cliente generó en su panel y te dictó (tipo TB-XXXX-XXXX). Vincula su cuenta a esta conversación y te autoriza a configurarle SOLO el canal que él eligió. Llámalo apenas te pase el código; luego confirma con él la empresa y el canal antes de crear nada.",
      inputSchema: z.object({ codigo: z.string().describe("el código que dictó el cliente, p.ej. TB-4K9M-2XQ7") }),
      async execute(ctx, input: { codigo: string }) {
        const r = await services(ctx).redeemAssistedCode(input.codigo);
        if (!r.ok) return { ok: false, message: r.error };
        const canal = r.channelName ? ` para el canal «${r.channelName}»` : "";
        return { ok: true, orgName: r.orgName, channelName: r.channelName, message: `Listo, quedé vinculado con «${r.orgName ?? "la cuenta del cliente"}»${canal}. Confírmale que vas a configurar esa cuenta antes de crear nada.` };
      },
    },
    {
      name: "getClientSetupState",
      description:
        "Consulta en qué paso va el montaje del cliente: el PASO guardado del viaje (journeyStep/journeyLabel) y cuántos agentes, flujos, servicios y documentos tiene. Úsalo al retomar para saber exactamente dónde quedaron y no repetir pasos. Requiere que el cliente haya autorizado el montaje asistido.",
      inputSchema: z.object({}),
      async execute(ctx) {
        return services(ctx).assistedSetupState();
      },
    },
    {
      name: "marcarPasoMontaje",
      description:
        "Guarda el PASO del viaje de implementación en el que va el cliente (1=activó prueba, 2=WhatsApp escritorio, 3=autorización, 4=plantillas, 5=entrevista, 6=agente creado, 7=conocimiento, 8=prueba en simulador, 9=conectar WhatsApp, 10=activar y cobrar). Márcalo CADA vez que completen un paso, para que al retomar sepas dónde quedaron sin re-preguntar.",
      inputSchema: z.object({
        step: z.number().int().min(1).max(10).describe("número de paso 1-10"),
        label: z.string().describe("breve descripción del paso, p. ej. 'entrevista completa'"),
      }),
      async execute(ctx, input: { step: number; label: string }) {
        return services(ctx).setSetupStep(input.step, input.label);
      },
    },
    {
      name: "upsertClientAgent",
      description:
        "Crea o actualiza el AGENTE del cliente con las instrucciones que redactaste desde su entrevista de negocio, y lo deja publicado. Requiere autorización del cliente. Solo toca su configuración (nunca sus conversaciones ni contactos).",
      inputSchema: z.object({
        slug: z.string().describe("identificador corto, p.ej. recepcionista"),
        name: z.string(),
        systemPrompt: z.string().min(20).describe("las instrucciones COMPLETAS del agente del cliente"),
        kind: z.string().optional(),
      }),
      async execute(ctx, input: { slug: string; name: string; systemPrompt: string; kind?: string }) {
        return services(ctx).assistedUpsertAgent(input);
      },
    },

    // ===== Administración de agenda (F8) — SOLO modo dueño (ownerOnly). Doble cerrojo:
    // no se exponen ni ejecutan si el contacto no es el dueño del negocio. Toda escritura
    // reusa la lógica del agenda.controller (la IA no escribe directo). Para cambios que
    // afectan citas, PRIMERO resume y pide confirmación al dueño (ver prompt). =====
    {
      name: "upsertProfessional",
      description: "DUEÑO: da de alta o edita a quien atiende (persona o recurso). Para alta: name (y opcional specialty, durationMin). Para editar: id + los campos a cambiar (active:false lo da de baja).",
      ownerOnly: true,
      inputSchema: z.object({ id: z.string().optional(), name: z.string().min(1), specialty: z.string().optional(), type: z.enum(["persona", "servicio"]).optional(), durationMin: z.number().int().min(5).max(1440).optional(), active: z.boolean().optional() }),
      async execute(ctx, input: { id?: string; name: string; specialty?: string; type?: "persona" | "servicio"; durationMin?: number; active?: boolean }) {
        return services(ctx).adminUpsertProfessional(input);
      },
    },
    {
      name: "updateProfessionalSchedule",
      description: "DUEÑO: fija el horario semanal de una persona. workingHours = bloques [{day:0-6 (0=domingo), start:'HH:MM', end:'HH:MM'}]. Reemplaza el horario actual de esa persona.",
      ownerOnly: true,
      inputSchema: z.object({ professionalId: z.string(), workingHours: z.array(z.object({ day: z.number().int().min(0).max(6), start: z.string().regex(/^\d{2}:\d{2}$/), end: z.string().regex(/^\d{2}:\d{2}$/) })).max(60) }),
      async execute(ctx, input: { professionalId: string; workingHours: Array<{ day: number; start: string; end: string }> }) {
        return services(ctx).adminUpdateProfessionalSchedule(input);
      },
    },
    {
      name: "addProfessionalTimeOff",
      description: "DUEÑO: bloquea un rango (vacaciones/feriado/ausencia) de una persona. from/to en ISO. Devuelve cuántas citas quedan afectadas en el rango para que ofrezcas reagendar o cancelar avisando.",
      ownerOnly: true,
      inputSchema: z.object({ professionalId: z.string(), from: z.string(), to: z.string(), reason: z.string().max(200).optional() }),
      async execute(ctx, input: { professionalId: string; from: string; to: string; reason?: string }) {
        return services(ctx).adminAddProfessionalTimeOff(input);
      },
    },
    {
      name: "updateBusinessHours",
      description: "DUEÑO: fija el horario de atención del local. businessHours = { mon:['09:00-13:00','15:00-19:00'], tue:[...], ... , sun:[] }.",
      ownerOnly: true,
      inputSchema: z.object({ businessHours: z.record(z.array(z.string())) }),
      async execute(ctx, input: { businessHours: Record<string, string[]> }) {
        return services(ctx).adminUpdateBusinessHours(input);
      },
    },
    {
      name: "updateServiceConfig",
      description: "DUEÑO: cambia la duración o el precio de un servicio (por id o por code). name opcional para renombrar.",
      ownerOnly: true,
      inputSchema: z.object({ serviceId: z.string().optional(), code: z.string().optional(), name: z.string().optional(), durationMin: z.number().int().min(5).max(1440).optional(), price: z.number().int().min(0).optional() }),
      async execute(ctx, input: { serviceId?: string; code?: string; name?: string; durationMin?: number; price?: number }) {
        return services(ctx).adminUpdateServiceConfig(input);
      },
    },
  ];
}
