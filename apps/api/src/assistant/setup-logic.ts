import { montosEnTexto } from "@conversia/agents";
import type { AssistantAction } from "@conversia/types";
import type { CopilotTarget } from "./actions";

/**
 * COP ETAPA 1 — la parte DECIDIBLE del copiloto, sin base de datos.
 *
 * Todo lo que aquí se decide (a qué pantalla llevar, qué resaltar, qué camino de WhatsApp
 * recomendar, cómo entender un horario dictado a mano) se puede probar con entradas y
 * salidas, sin sim ni Postgres. Las herramientas de `setup-tools.ts` leen y escriben; esto
 * decide. La separación es lo que permite que el guion del montaje tenga tests de verdad.
 */

// ---------------------------------------------------------------------------
// Acompañar: a qué pantalla va cada paso del montaje y qué se resalta ahí
// ---------------------------------------------------------------------------

/**
 * Pantalla —y, cuando existe, el elemento— que corresponden a cada paso del checklist
 * único. `target` es OPCIONAL a propósito: hay pasos que no tienen un control que señalar,
 * como publicar el asistente (lo hace el copiloto con su herramienta) o la prueba real (la
 * hace el dueño desde otro teléfono). Inventar un `data-copilot` para esos casos era
 * prometer un resaltado que nunca iba a aparecer.
 */
const PASO_A_PANTALLA: Record<string, { to: string; target?: CopilotTarget; text?: string }> = {
  negocio: { to: "/ajustes", target: "negocio-datos", text: "Completa aquí el nombre, rubro y dirección de tu negocio." },
  servicios: { to: "/agenda/configurar", target: "servicios", text: "Agrega cada servicio con su precio y cuánto dura." },
  agenda: { to: "/agenda/configurar", target: "profesionales", text: "Suma al menos una persona con su horario semanal." },
  asistente: { to: "/inicio" },
  whatsapp: { to: "/canales", target: "conectar-whatsapp", text: "Conecta tu WhatsApp aquí; toma unos 3 minutos." },
  prueba: { to: "/conversaciones" },
  // §5 — el texto dice CUÁL tarjeta y por qué. "Deja tu tarjeta" no distingue, y con una de
  // débito el cobro automático no existe: el cliente queda creyendo que está cubierto y el
  // día que se le acaben los créditos su asistente se pausa. Este resaltado es el único
  // momento en que está mirando justo el control donde elige.
  pago: {
    to: "/cobros",
    target: "plan",
    text: "Activa tu plan y deja una tarjeta de CRÉDITO: con débito no se pueden hacer cobros automáticos y tu asistente se pausaría al quedarse sin créditos.",
  },
  mini_sitio: { to: "/mini-sitio" },
  // No es un paso del checklist: es el «quiero que mi bot cobre». Las llaves las pega el dueño
  // en esa pantalla; Convi lo lleva y señala, nunca las pide ni las guarda.
  cobrar_clientes: {
    to: "/caja/cobrar",
    target: "cobrar-clientes",
    text: "Elige Flow o Getnet, pega tus llaves y activa el cobro: tu asistente manda el link con el monto exacto y la plata llega a tu cuenta.",
  },
};

/**
 * Las acciones con que el copiloto ACOMPAÑA un paso: lo lleva a la pantalla y le señala
 * qué tocar. Si el cliente ya está en esa pantalla no lo volvemos a navegar (navegar a
 * donde ya estás parpadea la página por nada), pero el resaltado se mantiene: es lo que
 * contesta "¿y dónde?".
 */
export function accionesParaPaso(stepKey: string, rutaActual?: string): AssistantAction[] {
  const destino = PASO_A_PANTALLA[stepKey];
  if (!destino) return [];
  const yaEstoy = (rutaActual ?? "").split("?")[0] === destino.to;
  const acciones: AssistantAction[] = [];
  if (!yaEstoy) acciones.push({ type: "navigate", to: destino.to });
  if (destino.target && destino.text) acciones.push({ type: "highlight", target: destino.target, text: destino.text });
  return acciones;
}

/** ¿Este paso tiene una pantalla a la que acompañar? (`acompanarPaso` falla si no.) */
export function pasoConocido(stepKey: string): boolean {
  return Object.prototype.hasOwnProperty.call(PASO_A_PANTALLA, stepKey);
}

/** ¿Este paso del montaje se completa con un clic del dueño que el copiloto no puede dar? */
export function pasoNecesitaClic(stepKey: string): "whatsapp" | "pago" | null {
  if (stepKey === "whatsapp") return "whatsapp";
  if (stepKey === "pago") return "pago";
  return null;
}

// ---------------------------------------------------------------------------
// WhatsApp: qué camino recomendar
// ---------------------------------------------------------------------------

export interface CanalFacts {
  /** Canales activos del tenant. */
  activos: number;
  /** Canales activos SIN agente asignado (conectados y mudos). */
  sinAgente: number;
  /** El dueño dijo que ya atiende por WhatsApp con su número. */
  yaAtiendePorWhatsapp: boolean;
  /** Último error de integración del canal, si hubo. */
  ultimoError: string | null;
}

export type CaminoWhatsapp = "coexistencia" | "numero_nuevo" | "asignar_agente" | "revisar_error" | "listo";

/**
 * Diagnóstico del canal. El orden de las reglas es el que importa:
 *
 *  1. Un canal conectado SIN agente es el peor estado posible y no se ve: el número recibe
 *     y nadie responde (hallazgo 2 de la auditoría). Va primero, antes que cualquier
 *     recomendación de conectar nada.
 *  2. Un error de integración se explica antes de proponer caminos nuevos: si Meta rechazó
 *     algo, conectar otra vez da el mismo error.
 *  3. Recién entonces se elige camino, y por defecto es COEXISTENCIA: conserva el número y
 *     los chats del dueño y normalmente no pide verificación del negocio.
 */
export function diagnosticarCanal(f: CanalFacts): CaminoWhatsapp {
  if (f.activos > 0 && f.sinAgente > 0) return "asignar_agente";
  if (f.activos === 0 && f.ultimoError) return "revisar_error";
  if (f.activos > 0) return "listo";
  return f.yaAtiendePorWhatsapp ? "coexistencia" : "numero_nuevo";
}

/** Texto para el dueño de cada diagnóstico (sin jerga: nada de "WABA" ni "defaultAgentId"). */
export function explicarCamino(camino: CaminoWhatsapp): string {
  switch (camino) {
    case "asignar_agente":
      return "Tu número está conectado pero no tiene asistente asignado, así que los mensajes llegan y nadie contesta. Lo asigno y queda andando.";
    case "revisar_error":
      return "El último intento de conexión falló. Te cuento qué pasó y lo resolvemos antes de volver a intentar.";
    case "listo":
      return "Tu WhatsApp ya está conectado con tu asistente atendiendo.";
    case "coexistencia":
      return "Como ya atiendes por WhatsApp, lo mejor es conectar ESE mismo número: mantienes tu teléfono y tus chats, no necesitas página web ni cuenta de Facebook, y tú puedes seguir respondiendo a mano cuando quieras.";
    case "numero_nuevo":
      return "Puedes conectar el número que ya usas (mantienes tus chats y es lo más rápido) o pedir un número nuevo dedicado. Si eliges uno nuevo, Meta puede pedirte verificar el negocio, que es un trámite suyo de una sola vez.";
  }
}

// ---------------------------------------------------------------------------
// Horario de atención: entender lo que el dueño dicta
// ---------------------------------------------------------------------------

export const DIAS_SEMANA = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type DiaSemana = (typeof DIAS_SEMANA)[number];

const ALIAS_DIA: Record<string, DiaSemana> = {
  lun: "mon", lunes: "mon", mon: "mon", monday: "mon",
  mar: "tue", martes: "tue", tue: "tue", tuesday: "tue",
  mie: "wed", mié: "wed", miercoles: "wed", miércoles: "wed", wed: "wed", wednesday: "wed",
  jue: "thu", jueves: "thu", thu: "thu", thursday: "thu",
  vie: "fri", viernes: "fri", fri: "fri", friday: "fri",
  sab: "sat", sáb: "sat", sabado: "sat", sábado: "sat", sat: "sat", saturday: "sat",
  dom: "sun", domingo: "sun", sun: "sun", sunday: "sun",
};

/** Normaliza el nombre de un día a la clave que guarda la organización. `null` si no se entiende. */
export function normalizarDia(input: string): DiaSemana | null {
  const k = input.trim().toLowerCase().replace(/\.$/, "");
  return ALIAS_DIA[k] ?? null;
}

/**
 * Normaliza una hora a `HH:MM`. Acepta lo que el dueño dice de verdad: "9", "9:00", "09.00",
 * "18", "6pm". Devuelve `null` si no es una hora del día — y eso incluye "25:00", porque un
 * horario inválido guardado es un bot que ofrece horas que no existen.
 */
export function normalizarHora(input: string): string | null {
  const s = input.trim().toLowerCase().replace(/\s+/g, "");
  const pm = /pm$/.test(s);
  const am = /am$/.test(s);
  const limpio = s.replace(/[ap]m$/, "");
  const m = /^(\d{1,2})(?:[:.h](\d{2}))?$/.exec(limpio);
  if (!m) return null;
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  if (!Number.isFinite(h) || !Number.isFinite(min) || min > 59) return null;
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  if (h > 23) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export interface TramoEntrada { dia: string; desde: string; hasta: string }

/**
 * Convierte los tramos que dicta el dueño en el formato que guarda la organización
 * (`settings.businessHours.hours = { mon: [{from,to}] }`). Descarta lo que no se entiende
 * y lo informa, en vez de guardar medio horario en silencio: un horario incompleto hace
 * que el bot diga "no hay horas" en días que sí abren.
 */
/**
 * Los montos que el DUEÑO escribió, como los escribe un chileno: "12000", "12.000", "$12.000",
 * "12 mil", "12k", "12 lucas". Sirve para una sola cosa: que Convi no ponga un precio que nadie
 * le dijo.
 *
 * Caso de la prueba funcional del 3-dic-2026: el dueño de una barbería dijo "los precios que
 * vienen cargados me parecen bien" y Convi creó "Corte de cabello $12.000" y "Afeitado $8.000",
 * al lado de los "Corte de pelo $10.000" de la plantilla. El bot del negocio iba a cotizar con
 * los dos. Que la regla viva en el servidor y no en el prompt es lo que la hace confiable: el
 * modelo que inventó el precio es el mismo que leería la instrucción de no inventarlo.
 */
export function montosDelDueno(texto: string): Set<number> {
  return montosEnTexto(texto);
}

/** ¿Ese precio lo dijo el dueño en la conversación? */
export function precioDichoPorElDueno(precio: number, textoDelDueno: string): boolean {
  return montosDelDueno(textoDelDueno).has(Math.round(precio));
}

const PALABRAS_VACIAS = new Set(["de", "del", "la", "el", "los", "las", "y", "con", "para", "en", "por", "a", "al", "un", "una", "o", "sin"]);
const palabrasDe = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !PALABRAS_VACIAS.has(w));

/**
 * Servicios YA cargados que se parecen al que se quiere crear: comparten una palabra con
 * contenido ("Corte de cabello" ↔ "Corte de pelo") o uno contiene al otro. Ante eso se PREGUNTA
 * si es el mismo, no se crea un duplicado con otro precio.
 */
export function serviciosParecidos<T extends { name: string }>(nombre: string, existentes: T[]): T[] {
  const propias = new Set(palabrasDe(nombre));
  const plano = nombre.toLowerCase().trim();
  return existentes.filter((e) => {
    const otro = e.name.toLowerCase().trim();
    if (otro.includes(plano) || plano.includes(otro)) return true;
    return palabrasDe(e.name).some((w) => propias.has(w));
  });
}

/** El número de día que usa la agenda de los profesionales: 0 = domingo … 6 = sábado. */
const NUMERO_DE_DIA: Record<DiaSemana, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/**
 * El horario de un PROFESIONAL, en el formato de su agenda: `[{ day: 0-6, start, end }]`.
 *
 * `construirHorario` devuelve el horario por CLAVE de día ("mon", "tue"…), que es como se guarda
 * el horario del LOCAL. Convi guardaba esas mismas claves en el horario del profesional, y la
 * agenda compara el día como NÚMERO: el profesional que cargaba Convi quedaba sin una sola hora
 * ofrecible y el checklist lo daba por listo. Vale para crearlo y para editarlo.
 */
export function bloquesDelProfesional(hours: Record<string, { from: string; to: string }[]>): { day: number; start: string; end: string }[] {
  const out: { day: number; start: string; end: string }[] = [];
  for (const dia of DIAS_SEMANA) {
    for (const t of hours[dia] ?? []) out.push({ day: NUMERO_DE_DIA[dia], start: t.from, end: t.to });
  }
  return out;
}

export function construirHorario(tramos: TramoEntrada[]): {
  hours: Record<string, { from: string; to: string }[]>;
  descartados: string[];
} {
  const hours: Record<string, { from: string; to: string }[]> = {};
  const descartados: string[] = [];
  for (const t of tramos) {
    const dia = normalizarDia(String(t?.dia ?? ""));
    const from = normalizarHora(String(t?.desde ?? ""));
    const to = normalizarHora(String(t?.hasta ?? ""));
    if (!dia || !from || !to) {
      descartados.push(`${t?.dia ?? "?"} ${t?.desde ?? "?"}-${t?.hasta ?? "?"}`);
      continue;
    }
    if (from >= to) {
      // Un tramo que cierra antes de abrir es un error de dictado, no un turno de noche:
      // guardarlo deja el día sin disponibilidad real.
      descartados.push(`${t.dia} ${from}-${to} (cierra antes de abrir)`);
      continue;
    }
    const lista = (hours[dia] ??= []);
    if (lista.length >= 4) {
      descartados.push(`${t.dia} ${from}-${to} (más de 4 tramos en el día)`);
      continue;
    }
    if (lista.some((x) => x.from === from && x.to === to)) continue;
    lista.push({ from, to });
  }
  for (const dia of Object.keys(hours)) hours[dia].sort((a, b) => a.from.localeCompare(b.from));
  return { hours, descartados };
}

/** Resumen legible del horario guardado, para confirmarle al dueño lo que quedó. */
export function resumirHorario(hours: Record<string, { from: string; to: string }[]>): string {
  const nombre: Record<string, string> = { mon: "lun", tue: "mar", wed: "mié", thu: "jue", fri: "vie", sat: "sáb", sun: "dom" };
  const partes = DIAS_SEMANA.filter((d) => (hours[d] ?? []).length > 0).map(
    (d) => `${nombre[d]} ${hours[d].map((t) => `${t.from}-${t.to}`).join(" y ")}`,
  );
  return partes.length ? partes.join(" · ") : "sin horario";
}

/**
 * ¿POR QUÉ NO ME DEJA AVANZAR? — diagnóstico de la CUENTA, no del canal.
 *
 * El caso que lo pidió (11-nov-2026): el dueño no podía conectar su WhatsApp y le preguntó a
 * Convi. Convi miró los canales —que es lo único que sabía mirar— no encontró nada raro y
 * contestó algo genérico. El bloqueo no estaba en el canal: estaba en la CUENTA, que figuraba
 * con la vigencia vencida pese a tener el plan pagado, y el 403 llegaba antes de siquiera
 * mirar el límite de canales. Convi tenía los ojos en el lugar equivocado.
 *
 * La regla de vigencia NO se reimplementa acá: se recibe ya evaluada con `evaluarVigencia`,
 * la misma que usan el 403 del api y el corte de IA del worker. Si Convi explicara con una
 * copia de la regla, volvería a mentir el día que una de las dos cambie — que es exactamente
 * cómo nació este bug.
 */
export interface CuentaEntrada {
  /** Estado de la organización: SUSPENDED/CANCELLED cortan por su cuenta. */
  orgStatus: string | null | undefined;
  /** Marca de la organización, para detectar un plan de otra marca. */
  orgBrand: string | null | undefined;
  /** Vigencia YA evaluada (packages/agents). `null` si el caller no la trae. */
  vigencia: { vigente: boolean; motivo: string; validUntil: string | null; cubiertoHasta: string | null } | null;
  plan: { code: string; name: string; brand: string | null; priceClp: number | null; active: boolean } | null;
  suscripcion: { status: string | null; periodEnd: string | null } | null;
  /**
   * E2.b — hay un pago registrado y la suscripción no quedó activa. Es la ÚNICA forma en que
   * una vigencia vencida es culpa nuestra, y por eso es el único caso que se escala.
   */
  pagoRegistradoSinSuscripcion?: boolean;
}

export interface Bloqueo {
  /** Qué está pasando, en una línea y sin jerga. */
  que: string;
  /** Por qué pasa. */
  porque: string;
  /** Qué hacer. `null` cuando no lo puede resolver el dueño solo. */
  comoSeArregla: string | null;
  /** true si lo tiene que resolver el equipo, no el cliente. */
  loResuelveElEquipo: boolean;
}

export interface CuentaDiagnostico {
  /** ¿Puede crear recursos (canales, asistentes, flujos) ahora mismo? */
  puedeCrear: boolean;
  bloqueos: Bloqueo[];
  /** Cosas que no bloquean pero están mal y conviene decir. */
  avisos: string[];
  resumen: string;
}

export function diagnosticarCuenta(e: CuentaEntrada): CuentaDiagnostico {
  const bloqueos: Bloqueo[] = [];
  const avisos: string[] = [];

  const status = (e.orgStatus ?? "").toUpperCase();
  if (status === "SUSPENDED" || status === "CANCELLED") {
    bloqueos.push({
      que: "La cuenta está suspendida.",
      porque: status === "CANCELLED" ? "La cuenta figura cancelada." : "La cuenta figura suspendida.",
      comoSeArregla: "Regularizar el plan para volver a operar.",
      loResuelveElEquipo: false,
    });
  }

  // Vigencia. El caso interesante no es la vencida de verdad, sino la que CONTRADICE a la
  // suscripción: ahí el dueño no tiene nada que regularizar y hay que decírselo así, porque
  // mandarlo a pagar algo que ya pagó es la peor respuesta posible.
  if (e.vigencia && !e.vigencia.vigente) {
    /**
     * E2.b — la vigencia vencida es, salvo una inconsistencia NUESTRA, algo que el cliente
     * resuelve pagando. Y desde #639 no puede estar vencida "aunque el plan esté al día":
     * `evaluarVigencia` ya hace mandar a la suscripción viva sobre un `validUntil` viejo.
     *
     * Queda una sola excepción real y vale la pena distinguirla: que exista un PAGO
     * registrado y la suscripción no se haya creado. Eso es un error de nuestro lado, el
     * cliente no tiene nada que arreglar, y hay que decírselo con esas palabras.
     */
    const pagoSinSuscripcion = e.pagoRegistradoSinSuscripcion === true;
    bloqueos.push(
      pagoSinSuscripcion
        ? {
            que: "Tenemos tu pago registrado pero la suscripción no quedó activa.",
            porque: "Es una inconsistencia nuestra, no tuya: el pago entró y la activación no se completó.",
            comoSeArregla: null,
            loResuelveElEquipo: true,
          }
        : {
            que: "La vigencia del servicio venció.",
            porque: "La fecha de corte del servicio ya pasó y no hay un período pagado que la cubra.",
            comoSeArregla: "Renovar el plan para seguir operando.",
            loResuelveElEquipo: false,
          },
    );
  }

  if (!e.plan) {
    avisos.push("La cuenta no tiene un plan asignado: se le aplican los límites del plan gratuito.");
  } else {
    /**
     * El aviso de «plan retirado» es para una cuenta VIEJA que quedó aparcada en un plan que
     * se sacó del catálogo. NO es para la prueba del registro.
     *
     * Lo que pasaba (comprobado el 30-nov-2026 con IA real): el plan `conversia_v2_trial`
     * («Prueba Conversia») está `active = false` A PROPÓSITO, para que no salga en el catálogo
     * público — y es el plan que el registro le asigna a TODO cliente nuevo (191 suscripciones
     * en la base de simulación). Así que este aviso viajaba en el estado de cuenta de cada
     * recién llegado, y el asistente se lo relataba: «tu cuenta está en un plan de prueba que
     * ya no está vigente, te recomiendo activar un plan actual». A un cliente que acababa de
     * registrarse, y en respuesta a una pregunta que no tenía nada que ver.
     *
     * Una suscripción en prueba está en el plan de prueba por definición: ahí no hay nada que
     * avisar.
     */
    if (e.plan.active === false && e.suscripcion?.status !== "TRIALING") {
      avisos.push(`La cuenta está en «${e.plan.name}», un plan que ya no está activo en el catálogo. Conviene moverla a uno vigente.`);
    }
    const marcaOrg = (e.orgBrand ?? "").toLowerCase();
    const marcaPlan = (e.plan.brand ?? "").toLowerCase();
    if (marcaOrg && marcaPlan && marcaOrg !== marcaPlan) {
      avisos.push(`La cuenta está en un plan de otra marca («${e.plan.name}»), así que sus límites y su forma de cobro no son los que le corresponden.`);
    }
  }

  const puedeCrear = bloqueos.length === 0;
  const resumen = puedeCrear
    ? "La cuenta está en condiciones de operar."
    : bloqueos.some((b) => b.loResuelveElEquipo)
      ? "Hay algo del lado nuestro que está bloqueando la cuenta; no es nada que el cliente tenga que pagar ni arreglar."
      : "Hay un bloqueo en la cuenta que el cliente puede resolver.";

  return { puedeCrear, bloqueos, avisos, resumen };
}

/**
 * LOS PASOS QUE FALTAN, EN ORDEN, para que Convi no se salte ninguno.
 *
 * Convi veía solo «el siguiente paso». En la prueba funcional del 3-dic-2026, tras guardar los
 * datos del negocio saltó a «conectar WhatsApp» (el dueño había dicho «asistente de WhatsApp»);
 * el dueño contestó «eso lo hago después» y Convi se despidió con el profesional, los horarios y
 * el asistente sin hacer, aunque nada de eso necesita WhatsApp. Con la lista a la vista, y la
 * regla de seguir con el siguiente que SÍ se puede, el montaje no se queda a medias.
 */
export function pasosPendientesEnOrden(steps: ReadonlyArray<{ label: string; done: boolean; blocking: boolean }>): string[] {
  return steps.filter((s) => s.blocking && !s.done).map((s) => s.label);
}

/**
 * LA PLANTILLA QUE QUISO DECIR CONVI.
 *
 * `crearAsistente` pide la CLAVE de una plantilla (`recepcion`), pero el modelo a veces manda el
 * rubro (`barberia`) o el nombre que leyó («Recepción»). En la prueba funcional del 3-dic-2026
 * eso terminó en Convi diciéndole al dueño «no encontré la plantilla "barberia", la única
 * disponible es "Recepción"», un detalle interno que no le sirve de nada. Se acepta la clave,
 * el nombre (sin tildes ni mayúsculas) y, si el rubro tiene UNA sola plantilla, esa.
 */
export function elegirPlantilla<T extends { slug: string; name?: string }>(agentes: readonly T[], pedido: string, rubro: string | null): T | null {
  const norm = (x: string) => x.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, " ").trim();
  const p = norm(pedido);
  if (!p) return null;
  const exacta = agentes.find((a) => a.slug === pedido) ?? agentes.find((a) => norm(a.slug) === p || norm(a.name ?? "") === p);
  if (exacta) return exacta;
  if (agentes.length === 1 && (p === norm(rubro ?? "") || /^(general|del rubro|rubro|default|predeterminada?)$/.test(p))) return agentes[0]!;
  return null;
}
