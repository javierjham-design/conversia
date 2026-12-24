/**
 * L1 (dic-2026) — CONVI TOMA LA INICIATIVA: las reglas que deciden QUÉ le propone al dueño y CUÁNDO.
 *
 * Todo lo de acá es PURO (sin base, sin reloj, sin red): el worker junta los hechos de cada tenant, estas
 * funciones deciden, y el worker escribe. Así cada regla se prueba con un reloj fijo y un tenant inventado.
 *
 * Las cinco reglas del encargo que no son negociables viven en `filtrarCandidatas`:
 *  1. Silencio entre las 22:00 y las 08:00 HORA DEL TENANT (no de Chile ni del servidor).
 *  2. Nunca más de 2 propuestas abiertas por tenant.
 *  3. Una sola abierta por tipo (dedupe por tenant y tipo), y la misma ocurrencia nunca dos veces.
 *  4. «No me interesa» calla ese tipo 30 días.
 *  5. Nada se ejecuta solo: una propuesta es TEXTO + una acción guardada en el servidor, que corre recién
 *     cuando el dueño pulsa «Aplicar» (o dice que sí en el chat).
 */

export const TIPOS_DE_PROPUESTA = [
  "sin_responder",
  "respuesta_deficiente",
  "tope_ia",
  "creditos",
  "montaje_incompleto",
  "sin_prueba_real",
  "primeras_conversaciones",
  "resumen_semanal",
] as const;
export type TipoDePropuesta = (typeof TIPOS_DE_PROPUESTA)[number];

/** El orden de la lista ES la prioridad: con el tope de 2, primero lo que tiene a un cliente esperando. */
export const PRIORIDAD: Record<TipoDePropuesta, number> = Object.fromEntries(TIPOS_DE_PROPUESTA.map((t, i) => [t, i + 1])) as Record<TipoDePropuesta, number>;

export const MAX_ABIERTAS = 2;
export const SILENCIO_DESDE_HORA = 22;
export const SILENCIO_HASTA_HORA = 8;
export const DIAS_DE_SILENCIO_POR_NO_ME_INTERESA = 30;
/** Las conversaciones reales en que Convi las lee y propone ajustes. */
export const HITOS_DE_LECTURA = [3, 10, 30] as const;
const HORA_MS = 3_600_000;

/**
 * La org de la PLATAFORMA Conversia (la del bot vendedor y el soporte) no es un cliente: Convi no le propone
 * nada. Va por slug y no por `ASSISTED_SETUP_PROVIDER_ORG_ID`: esa variable es el proveedor del montaje
 * asistido (TuBot) y de ella cuelgan los permisos ya otorgados, así que no puede apuntar a esta org.
 */
export const SLUG_DE_LA_PLATAFORMA = "conversia";

/** ¿Convi le hace propuestas a esta org? PURA. */
export function recibePropuestasDeConvi(org: { slug: string | null | undefined }): boolean {
  return (org.slug ?? "").trim().toLowerCase() !== SLUG_DE_LA_PLATAFORMA;
}

/** Horas mínimas entre dos propuestas del mismo tipo (también tras «Después» o si venció sin respuesta). */
export const ENFRIAMIENTO_HORAS: Record<TipoDePropuesta, number> = {
  sin_responder: 3,
  respuesta_deficiente: 12,
  tope_ia: 12,
  creditos: 24,
  montaje_incompleto: 24,
  sin_prueba_real: 24,
  primeras_conversaciones: 0,
  resumen_semanal: 0,
};

/** Cuánto vive una propuesta abierta sin respuesta: después vence y deja de ocupar cupo. */
export const VIGENCIA_HORAS: Record<TipoDePropuesta, number> = {
  sin_responder: 24,
  respuesta_deficiente: 72,
  tope_ia: 24,
  creditos: 72,
  montaje_incompleto: 72,
  sin_prueba_real: 72,
  primeras_conversaciones: 7 * 24,
  resumen_semanal: 7 * 24,
};

/** Lo que el juez del vigilante marcó mal en una respuesta del tenant. */
export interface RespuestaMarcada {
  messageId: string;
  conversationId: string;
  score: number;
  flags: string[];
  motivo: string;
  sugerencia: string | null;
  en: Date;
  /** Lo que preguntó el cliente y lo que contestó el asistente (para mostrárselo al dueño). */
  pregunta?: string | null;
  respuesta?: string | null;
  contacto?: string | null;
}

export interface ClienteSinRespuesta {
  conversationId: string;
  contacto: string | null;
  desde: Date;
}

export interface HechosDelTenant {
  zonaHoraria: string;
  /** El primer asistente activo. */
  asistenteCreadoEn: Date | null;
  /** El canal de WhatsApp activo (el más viejo). */
  canalConectadoEn: Date | null;
  /** La última versión PUBLICADA de un asistente. */
  publicadoEn: Date | null;
  /** Conversaciones fuera del canal de pruebas (MOCK). */
  conversacionesReales: number;
  /** Respuestas marcadas por el juez en las últimas 24 h (score < 50 o bandera crítica). */
  respuestasMarcadas: RespuestaMarcada[];
  /** Clientes con el aviso `conversation.unanswered` reciente. */
  sinResponder: ClienteSinRespuesta[];
  /** El último aviso de saldo bajo (`credits.low` / `wallet.low`) reciente. */
  saldoBajo: { en: Date; evento: "credits.low" | "wallet.low"; restantes: number | null; dias: number | null } | null;
  /** El último aviso del tope diario de IA (L4) reciente. */
  topeIa: { en: Date; nivel: "aviso" | "alcanzado"; pct: number | null } | null;
}

export type EstadoDePropuesta = "open" | "applied" | "later" | "dismissed" | "expired" | "informed";

export interface PropuestaPrevia {
  kind: TipoDePropuesta;
  dedupeKey: string;
  status: EstadoDePropuesta;
  createdAt: Date;
  actedAt?: Date | null;
}

export interface Candidata {
  kind: TipoDePropuesta;
  dedupeKey: string;
  prioridad: number;
  datos: Record<string, unknown>;
}

/** Hora (0-23), día de la semana (0 = domingo) y fecha local del tenant. PURA. */
export function horaDelTenant(ahora: Date, zona: string): { hora: number; minuto: number; diaSemana: number; fecha: string } {
  let partes: Intl.DateTimeFormatPart[];
  try {
    partes = new Intl.DateTimeFormat("en-US", { timeZone: zona, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(ahora);
  } catch {
    // Una zona inválida en `organizations.timezone` no puede tumbar la pasada: hora oficial de Chile.
    partes = new Intl.DateTimeFormat("en-US", { timeZone: "America/Santiago", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short" }).formatToParts(ahora);
  }
  const v = (t: string) => partes.find((p) => p.type === t)?.value ?? "";
  const dias = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return { hora: Number(v("hour")) % 24, minuto: Number(v("minute")), diaSemana: dias.indexOf(v("weekday")), fecha: `${v("year")}-${v("month")}-${v("day")}` };
}

export function esHorarioDeSilencio(ahora: Date, zona: string): boolean {
  const { hora } = horaDelTenant(ahora, zona);
  return hora >= SILENCIO_DESDE_HORA || hora < SILENCIO_HASTA_HORA;
}

/** Semana ISO local (`2026-W52`): la llave del resumen semanal. PURA. */
export function semanaIsoDelTenant(ahora: Date, zona: string): string {
  const { fecha } = horaDelTenant(ahora, zona);
  const d = new Date(`${fecha}T00:00:00Z`);
  // El jueves de esa semana decide el año ISO (lunes = 1 … domingo = 7).
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const inicioDelAno = Date.UTC(d.getUTCFullYear(), 0, 1);
  const semana = Math.ceil(((d.getTime() - inicioDelAno) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(semana).padStart(2, "0")}`;
}

const horasDesde = (ahora: Date, d: Date | null | undefined) => (d ? (ahora.getTime() - d.getTime()) / HORA_MS : -Infinity);

/** Cuánto lleva algo, como lo diría una persona: «un día», «13 días», «6 semanas», «4 meses», «más de un año». PURA. */
export function haceCuanto(dias: number): string {
  const d = Math.max(1, Math.floor(dias));
  if (d < 2) return "un día";
  if (d < 14) return `${d} días`;
  if (d < 60) return `${Math.floor(d / 7)} semanas`;
  if (d < 365) return `${Math.floor(d / 30)} meses`;
  const anos = Math.floor(d / 365);
  return anos < 2 ? "más de un año" : `más de ${anos} años`;
}

const FLAGS_GRAVES = new Set(["precio_inventado", "derivacion_no_ejecutada"]);

/** Una respuesta del juez cuenta como deficiente con nota bajo 50 o una bandera crítica. PURA. */
export function esRespuestaDeficiente(r: { score: number; flags: readonly string[] }): boolean {
  return r.score < 50 || r.flags.some((f) => FLAGS_GRAVES.has(f));
}

/** El hito de lectura que corresponde ahora, o null. Si saltó de 2 a 12, toca el de 10 (no se leen dos). PURA. */
export function hitoDeLecturaPendiente(conversaciones: number, hechos: readonly number[]): number | null {
  const alcanzados = HITOS_DE_LECTURA.filter((h) => conversaciones >= h);
  if (!alcanzados.length) return null;
  const mayor = alcanzados[alcanzados.length - 1]!;
  const ultimoHecho = Math.max(0, ...hechos);
  return mayor > ultimoHecho ? mayor : null;
}

/**
 * LAS REGLAS: qué correspondería proponer con estos hechos, antes de los topes. PURA.
 * `hitosLeidos`: los hitos de lectura que ya tuvieron su propuesta (salen del historial).
 */
export function evaluarReglas(h: HechosDelTenant, ahora: Date, hitosLeidos: readonly number[] = []): Candidata[] {
  const out: Candidata[] = [];
  const { fecha, diaSemana, hora } = horaDelTenant(ahora, h.zonaHoraria);
  const c = (kind: TipoDePropuesta, dedupeKey: string, datos: Record<string, unknown> = {}) => out.push({ kind, dedupeKey, prioridad: PRIORIDAD[kind], datos });

  // montaje_incompleto: creó el asistente y a las 2 h no conectó canal; o conectó y a las 24 h no publicó.
  if (h.asistenteCreadoEn && !h.canalConectadoEn && horasDesde(ahora, h.asistenteCreadoEn) >= 2) {
    c("montaje_incompleto", `montaje_incompleto:conectar_canal:${fecha}`, { paso: "conectar_canal" });
  } else if (h.canalConectadoEn && !h.publicadoEn && horasDesde(ahora, h.canalConectadoEn) >= 24) {
    c("montaje_incompleto", `montaje_incompleto:publicar:${fecha}`, { paso: "publicar", diasConectado: Math.floor(horasDesde(ahora, h.canalConectadoEn) / 24) });
  }

  // sin_prueba_real: canal conectado hace 24 h, asistente publicado y ninguna conversación real.
  if (h.canalConectadoEn && h.publicadoEn && horasDesde(ahora, h.canalConectadoEn) >= 24 && h.conversacionesReales === 0) {
    c("sin_prueba_real", `sin_prueba_real:${fecha}`);
  }

  // primeras_conversaciones: al llegar a 3, 10 y 30 conversaciones reales.
  const hito = hitoDeLecturaPendiente(h.conversacionesReales, hitosLeidos);
  if (hito) c("primeras_conversaciones", `primeras_conversaciones:${hito}`, { hito });

  // respuesta_deficiente: la peor de las marcadas (las críticas primero).
  const marcadas = h.respuestasMarcadas.filter(esRespuestaDeficiente).sort((a, b) => Number(b.flags.some((f) => FLAGS_GRAVES.has(f))) - Number(a.flags.some((f) => FLAGS_GRAVES.has(f))) || a.score - b.score);
  if (marcadas[0]) c("respuesta_deficiente", `respuesta_deficiente:${marcadas[0].messageId}`, { respuesta: marcadas[0] });

  // sin_responder: el cliente que lleva más esperando.
  const esperando = [...h.sinResponder].sort((a, b) => a.desde.getTime() - b.desde.getTime());
  if (esperando[0]) c("sin_responder", `sin_responder:${esperando[0].conversationId}:${esperando[0].desde.toISOString().slice(0, 16)}`, { cliente: esperando[0], otros: esperando.length - 1 });

  // creditos y tope_ia: acompañan el aviso que ya salió (uno por día del tenant).
  if (h.saldoBajo) c("creditos", `creditos:${fecha}`, { ...h.saldoBajo });
  if (h.topeIa) c("tope_ia", `tope_ia:${h.topeIa.nivel}:${fecha}`, { ...h.topeIa });

  // resumen_semanal: lunes desde las 09:00 hora del tenant, si el asistente está atendiendo.
  if (h.publicadoEn && diaSemana === 1 && hora >= 9) c("resumen_semanal", `resumen_semanal:${semanaIsoDelTenant(ahora, h.zonaHoraria)}`);

  return out;
}

/**
 * LOS TOPES: de lo que correspondería, lo que de verdad se le dice ahora. PURA.
 * `historial`: las propuestas de los últimos 30 días del tenant (cualquier estado).
 */
export function filtrarCandidatas(candidatas: readonly Candidata[], historial: readonly PropuestaPrevia[], ahora: Date, zona: string): Candidata[] {
  if (esHorarioDeSilencio(ahora, zona)) return [];
  const abiertas = historial.filter((p) => p.status === "open");
  const cupo = MAX_ABIERTAS - abiertas.length;
  if (cupo <= 0) return [];
  const limiteSilencio = ahora.getTime() - DIAS_DE_SILENCIO_POR_NO_ME_INTERESA * 24 * HORA_MS;
  const callados = new Set(historial.filter((p) => p.status === "dismissed" && (p.actedAt ?? p.createdAt).getTime() >= limiteSilencio).map((p) => p.kind));
  const conAbierta = new Set(abiertas.map((p) => p.kind));
  const llaves = new Set(historial.map((p) => p.dedupeKey));
  const ultimaPorTipo = new Map<TipoDePropuesta, number>();
  for (const p of historial) ultimaPorTipo.set(p.kind, Math.max(ultimaPorTipo.get(p.kind) ?? 0, p.createdAt.getTime(), p.actedAt?.getTime() ?? 0));

  const elegidas: Candidata[] = [];
  const tiposElegidos = new Set<TipoDePropuesta>();
  for (const c of [...candidatas].sort((a, b) => a.prioridad - b.prioridad)) {
    if (elegidas.length >= cupo) break;
    if (callados.has(c.kind) || conAbierta.has(c.kind) || tiposElegidos.has(c.kind) || llaves.has(c.dedupeKey)) continue;
    const ultima = ultimaPorTipo.get(c.kind);
    if (ultima != null && ahora.getTime() - ultima < ENFRIAMIENTO_HORAS[c.kind] * HORA_MS) continue;
    elegidas.push(c);
    tiposElegidos.add(c.kind);
  }
  return elegidas;
}

/** ¿Venció esta propuesta abierta? PURA. */
export function propuestaVencida(p: { kind: TipoDePropuesta; createdAt: Date }, ahora: Date): boolean {
  return ahora.getTime() - p.createdAt.getTime() > VIGENCIA_HORAS[p.kind] * HORA_MS;
}

// ───────────────────────────── Lo que se ejecuta al decir «sí» ─────────────────────────────

/**
 * La acción de una propuesta. Se guarda EN EL SERVIDOR (como las confirmaciones de Convi): el navegador
 * solo manda el id de la propuesta, así que lo que se ejecuta es exactamente lo que el dueño leyó.
 */
export type AccionPropuesta =
  /** Agrega un bloque a las instrucciones del asistente, como BORRADOR (la versión publicada sigue atendiendo). */
  | { accion: "agregar_a_instrucciones"; texto: string }
  /** Prueba y publica el asistente (la herramienta de siempre, con su batería de QA). */
  | { accion: "publicar" }
  /** Una herramienta de Convi de la lista blanca, con su entrada fija. */
  | { accion: "herramienta"; tool: HerramientaDePropuesta; input: Record<string, unknown> }
  /** Lo que exige un clic del propio dueño (conectar WhatsApp): «Aplicar» le pone el botón. */
  | { accion: "boton"; label: string; kind: "whatsapp" | "pago" | "interno"; payload?: string };

/** Las únicas herramientas que una propuesta puede correr: ninguna cobra ni borra. */
export const HERRAMIENTAS_DE_PROPUESTA = ["esperarPruebaReal", "retomarBotEnConversacion", "asignarAsistenteACanal", "generarEnlaceDePago", "escalarAHumano"] as const;
export type HerramientaDePropuesta = (typeof HERRAMIENTAS_DE_PROPUESTA)[number];

export interface PropuestaRedactada {
  titulo: string;
  texto: string;
  /** Lo que hace «Aplicar». null = la propuesta es informativa (no ocupa cupo). */
  accion: AccionPropuesta | null;
  /** El texto del botón principal. */
  etiqueta: string;
}

/** Diagnóstico de un silencio (de `diagnostico-conversacion`). */
export interface DiagnosticoParaPropuesta {
  causa: string;
  que: string;
  comoSeArregla: string | null;
  herramienta: string | null;
}

export interface LecturaDeConversaciones {
  /** Temas que los clientes preguntaron y el asistente no supo contestar. */
  hallazgos: Array<{ tema: string; veces: number; ejemplo: string }>;
  /** Lo que se propone agregar a las instrucciones, o null si no hay nada que corregir. */
  instruccion: string | null;
  /** Una frase con lo que se vio. */
  resumen: string;
}

export interface ResumenDeLaSemana {
  conversaciones: number;
  respondidasPorElBot: number;
  derivadas: number;
  notaDeCalidad: number | null;
  juicios: number;
  sugerencia: string | null;
}

const recortar = (t: string | null | undefined, n: number) => {
  const s = String(t ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s;
};
const miles = (n: number) => Math.round(n).toLocaleString("es-CL");

const LO_QUE_PASO: Record<string, string> = {
  precio_inventado: "dio un precio que no está en tu lista",
  derivacion_no_ejecutada: "dijo que te pasaba la conversación pero no lo hizo",
  informacion_inventada: "dijo algo que no está en lo que le enseñaste",
  no_responde_la_pregunta: "no respondió lo que le preguntaron",
  dice_no_saber_teniendo_el_dato: "dijo no saber algo que sí tiene en sus instrucciones",
  herramienta_fallida_sin_aviso: "algo falló por dentro y no lo dijo",
  bucle_o_repeticion: "se repitió",
  respuesta_vacia_o_cortada: "la respuesta salió cortada",
  idioma_o_tono: "respondió con un tono que no es el tuyo",
};

/**
 * EL TEXTO DE CONVI y la acción de cada propuesta. PURA. `extra` trae lo que el worker juntó después de
 * elegirla (la lectura de las conversaciones, el diagnóstico, el resumen de la semana, los ids del canal).
 */
export function redactarPropuesta(
  c: Candidata,
  extra: {
    lectura?: LecturaDeConversaciones | null;
    diagnostico?: DiagnosticoParaPropuesta | null;
    semana?: ResumenDeLaSemana | null;
    asistenteId?: string | null;
    canalId?: string | null;
  } = {},
): PropuestaRedactada {
  const d = c.datos;
  switch (c.kind) {
    case "montaje_incompleto": {
      if (d.paso === "conectar_canal") {
        return {
          titulo: "Falta conectar tu WhatsApp",
          texto: "Tu asistente ya está creado, pero todavía no está conectado a tu WhatsApp, así que nadie le puede escribir. Conectarlo toma unos minutos y te acompaño paso a paso.",
          accion: { accion: "boton", label: "Conectar WhatsApp", kind: "whatsapp", payload: "coexistencia" },
          etiqueta: "Hazlo por mí",
        };
      }
      // Lo que lleva conectado sale de la fecha real del canal (antes la frase decía «un día» siempre, y a un
      // tenant conectado hace 43 días le llegó así). Sin el dato no se inventa una duración.
      const dias = typeof d.diasConectado === "number" && Number.isFinite(d.diasConectado) ? d.diasConectado : null;
      const conectado = dias === null ? "ya está conectado" : `está conectado desde hace ${haceCuanto(dias)}`;
      return {
        titulo: "Tu asistente sigue en borrador",
        texto: `Tu WhatsApp ${conectado}, pero el asistente sigue en borrador: los mensajes que lleguen no los va a contestar. Si quieres, lo pruebo y lo publico ahora.`,
        accion: { accion: "publicar" },
        etiqueta: "Hazlo por mí",
      };
    }

    case "sin_prueba_real":
      return {
        titulo: "Prueba tu asistente desde tu celular",
        texto:
          "Tu asistente está publicado y conectado, pero todavía no atendió ninguna conversación. La mejor prueba es escribirle tú desde tu celular personal (no desde el número del negocio), como si fueras un cliente: pregúntale por un servicio y pide una hora. ¿Reviso si ya respondió?",
        accion: { accion: "herramienta", tool: "esperarPruebaReal", input: {} },
        etiqueta: "Revisar la prueba",
      };

    case "primeras_conversaciones": {
      const l = extra.lectura;
      const n = Number(d.hito ?? 0);
      if (!l || !l.instruccion) {
        return {
          titulo: `Leí tus primeras ${n} conversaciones`,
          texto: `Tu asistente ya atendió ${n} conversaciones reales y las leí. ${l?.resumen ?? "Las llevó bien: no encontré preguntas que se quedaran sin respuesta."}`,
          accion: null,
          etiqueta: "Entendido",
        };
      }
      return {
        titulo: `Leí tus primeras ${n} conversaciones`,
        texto: `Tu asistente ya atendió ${n} conversaciones reales y las leí. ${l.resumen} Te propongo agregarle esto a sus instrucciones: «${recortar(l.instruccion, 600)}». ¿Lo agrego? Queda en borrador hasta que lo publiques.`,
        accion: { accion: "agregar_a_instrucciones", texto: l.instruccion },
        etiqueta: "Agregarlo",
      };
    }

    case "respuesta_deficiente": {
      const r = d.respuesta as RespuestaMarcada;
      const paso = r.flags.map((f) => LO_QUE_PASO[f]).find(Boolean) ?? "no respondió bien";
      const quien = r.contacto ? ` a ${r.contacto}` : "";
      const cita = [r.pregunta ? `El cliente preguntó «${recortar(r.pregunta, 160)}»` : "", r.respuesta ? `y el asistente contestó «${recortar(r.respuesta, 220)}»` : ""].filter(Boolean).join(" ");
      const base = `El control de calidad marcó una respuesta de tu asistente${quien}: ${paso}. ${cita ? `${cita}. ` : ""}${recortar(r.motivo, 240)}`.trim();
      if (!r.sugerencia) {
        return { titulo: "Una respuesta de tu asistente salió mal", texto: `${base} Mírala y dime cómo debería haber respondido: lo corrijo yo.`, accion: { accion: "boton", label: "Ver la conversación", kind: "interno", payload: "/conversaciones" }, etiqueta: "Ver la conversación" };
      }
      return {
        titulo: "Una respuesta de tu asistente salió mal",
        texto: `${base} Te propongo corregirlo agregando a sus instrucciones: «${recortar(r.sugerencia, 400)}». ¿Lo agrego? Queda en borrador hasta que lo publiques.`,
        accion: { accion: "agregar_a_instrucciones", texto: r.sugerencia },
        etiqueta: "Corregirlo",
      };
    }

    case "sin_responder": {
      const cl = d.cliente as ClienteSinRespuesta;
      const otros = Number(d.otros ?? 0);
      const quien = cl.contacto || "Un cliente";
      const dg = extra.diagnostico;
      const porque = dg ? ` ${dg.que}${dg.comoSeArregla ? ` ${dg.comoSeArregla}` : ""}` : "";
      const mas = otros > 0 ? ` Hay ${otros} ${otros === 1 ? "cliente más" : "clientes más"} esperando.` : "";
      const accion: AccionPropuesta =
        dg?.herramienta === "retomarBotEnConversacion"
          ? { accion: "herramienta", tool: "retomarBotEnConversacion", input: { conversacionId: cl.conversationId } }
          : dg?.herramienta === "asignarAsistenteACanal" && extra.asistenteId
            ? { accion: "herramienta", tool: "asignarAsistenteACanal", input: { asistenteId: extra.asistenteId, ...(extra.canalId ? { canalId: extra.canalId } : {}) } }
            : dg?.herramienta === "generarEnlaceDePago"
              ? { accion: "herramienta", tool: "generarEnlaceDePago", input: { tipo: "pack" } }
              : { accion: "boton", label: "Ver la conversación", kind: "interno", payload: "/conversaciones" };
      return {
        titulo: `${quien} está esperando respuesta`,
        texto: `${quien} te escribió y el asistente no le respondió.${porque}${mas}`,
        accion,
        etiqueta: accion.accion === "boton" ? "Ver la conversación" : "Arreglarlo",
      };
    }

    case "creditos": {
      const restantes = d.restantes == null ? null : Number(d.restantes);
      const dias = d.dias == null ? null : Number(d.dias);
      const unidad = d.evento === "wallet.low" ? "conversaciones" : "créditos";
      const cuanto = restantes != null ? `Te quedan ${miles(restantes)} ${unidad}` : `Te quedan pocos ${unidad}`;
      const alcance = dias != null && dias > 0 ? `; al ritmo de esta semana te alcanzan para unos ${miles(dias)} ${dias === 1 ? "día" : "días"}` : "";
      return {
        titulo: `Te quedan pocos ${unidad}`,
        texto: `${cuanto}${alcance}. Si se acaban, el asistente deja de responder con IA. ¿Te preparo el enlace para recargar?`,
        accion: { accion: "herramienta", tool: "generarEnlaceDePago", input: { tipo: "pack" } },
        etiqueta: "Preparar el enlace",
      };
    }

    case "tope_ia": {
      const alcanzado = d.nivel === "alcanzado";
      const pct = d.pct == null ? null : Number(d.pct);
      return {
        titulo: alcanzado ? "Tu asistente llegó a su tope diario de IA" : "Tu asistente va cerca de su tope diario de IA",
        texto: alcanzado
          ? "Hoy tu asistente llegó a su tope diario de IA: hasta la medianoche tus clientes reciben «estamos con alta demanda, te escribimos en breve» y las conversaciones quedan para tu equipo. Si esperas más días así, le pido al equipo de Conversia que revise tu tope."
          : `Hoy tu asistente ya usó el ${pct ?? 80} % de su tope diario de IA. Si llega al 100 %, hasta la medianoche tus clientes reciben «te escribimos en breve». Si esperas un día con mucho movimiento, le pido al equipo de Conversia que revise tu tope.`,
        accion: { accion: "herramienta", tool: "escalarAHumano", input: { motivo: "pidio_una_persona", detalle: `Pide revisar su tope diario de IA (${alcanzado ? "lo alcanzó hoy" : `va en el ${pct ?? 80} % hoy`}).` } },
        etiqueta: "Pedir que lo revisen",
      };
    }

    case "resumen_semanal": {
      const s = extra.semana;
      if (!s) return { titulo: "Tu semana", texto: "Esta semana no hubo conversaciones con tu asistente.", accion: null, etiqueta: "Entendido" };
      const nota = s.notaDeCalidad != null && s.juicios >= 5 ? ` Nota de calidad: ${s.notaDeCalidad}/100 (de ${s.juicios} respuestas revisadas).` : "";
      const sug = s.sugerencia ? ` Una sugerencia: ${s.sugerencia}` : "";
      return {
        titulo: "Tu semana con el asistente",
        texto: `Tu semana: ${miles(s.conversaciones)} ${s.conversaciones === 1 ? "conversación" : "conversaciones"}, ${miles(s.respondidasPorElBot)} respondidas por el asistente y ${miles(s.derivadas)} derivadas a tu equipo.${nota}${sug}`,
        accion: null,
        etiqueta: "Entendido",
      };
    }
  }
}

/** Una sola sugerencia para el resumen, de la bandera que más se repitió en la semana. PURA. */
export function sugerenciaDeLaSemana(flags: readonly string[]): string | null {
  const cuenta = new Map<string, number>();
  for (const f of flags) cuenta.set(f, (cuenta.get(f) ?? 0) + 1);
  const [top] = [...cuenta.entries()].sort((a, b) => b[1] - a[1]);
  if (!top) return null;
  const SUG: Record<string, string> = {
    demasiado_larga: "tus clientes reciben respuestas largas; puedo pedirle al asistente que conteste en dos o tres frases.",
    cierre_sin_siguiente_paso: "varias conversaciones terminaron sin ofrecer agendar o pagar; puedo pedirle que siempre cierre con el paso siguiente.",
    no_responde_la_pregunta: "algunas preguntas quedaron sin respuesta; cuéntame cuáles son las más comunes y se las enseño.",
    dice_no_saber_teniendo_el_dato: "el asistente dijo no saber cosas que tiene en sus instrucciones; puedo ordenarlas para que las encuentre.",
    precio_inventado: "dio precios que no están en tu lista; revisemos juntos los precios de tus servicios.",
    informacion_inventada: "dijo cosas que no le enseñaste; puedo pedirle que, si no sabe, lo consulte con tu equipo.",
    derivacion_no_ejecutada: "prometió pasar conversaciones a tu equipo sin hacerlo; revisemos a quién deriva.",
  };
  return SUG[top[0]] ?? null;
}

/**
 * Las instrucciones con el ajuste agregado, para el BORRADOR. Idempotente: si el texto ya está, no se
 * repite (dos clics, o la misma corrección por el chat y por el botón). PURA.
 */
export function instruccionesConAjuste(actuales: string, ajuste: string, fecha: string): string {
  const limpio = ajuste.trim();
  if (!limpio) return actuales;
  if (actuales.includes(limpio)) return actuales;
  return `${actuales.trimEnd()}\n\n# Ajuste de Convi (${fecha})\n${limpio}`.slice(0, 20_000);
}

// ───────────────────────── Lectura de las primeras conversaciones (sin IA) ─────────────────────────

/** Frases con que un asistente admite que no tiene el dato (o lo pasa a una persona por eso). */
const NO_LO_SABE = [
  /no (tengo|cuento con|manejo|dispongo de)( (esa|ese|la|el|esta|este))? ?(informaci[oó]n|dato|detalle)/i,
  /no (lo )?s[eé]\b/i,
  /no estoy (segur[oa])/i,
  /(lo )?consult(o|ar[eé]|amos) con (el|nuestro|mi) equipo/i,
  /te (comunico|derivo|paso) con/i,
  /no puedo (ayudarte|responder|confirmarte) (con )?eso/i,
  /no tengo (el|ese|ese) dato/i,
];
const VACIAS = new Set(
  "a al algo alguna alguno algun como con cual cuales cuando cuanto cuanta cuantos cuantas de del donde el ella en es esa ese eso esta este esto estan hay hola la las le les lo los me mi mis muy no nos o para pero por que quiero queria saber se si sin su sus te tiene tienen tienes tu un una uno unos unas y ya buenas buenos dias tardes noches gracias favor puedo podria seria hacen dan precio valor"
    .split(" "),
);
const sinTildes = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** El tema de una pregunta: sus palabras con contenido, la más larga primero. PURA. */
export function temaDeLaPregunta(pregunta: string): string | null {
  const palabras = sinTildes(pregunta).replace(/[^a-z0-9ñ ]+/g, " ").split(/\s+/).filter((p) => p.length >= 4 && !VACIAS.has(p));
  if (!palabras.length) return null;
  return [...palabras].sort((a, b) => b.length - a.length)[0]!;
}

/**
 * LEE las conversaciones y junta lo que el asistente no supo contestar. PURA y sin IA: es la que corre
 * cuando no hay proveedor (simulación) o cuando el tope de la plataforma ya se gastó. La instrucción que
 * propone NO inventa la respuesta (no la sabe): le enseña al asistente a no improvisar y a pasarlo al
 * equipo, y le pide al dueño el dato para agregarlo tal cual.
 */
export function leerConversacionesSinIa(conversaciones: ReadonlyArray<ReadonlyArray<{ direction: "INBOUND" | "OUTBOUND"; text: string }>>): LecturaDeConversaciones {
  const temas = new Map<string, { veces: number; ejemplo: string }>();
  for (const msgs of conversaciones) {
    const vistos = new Set<string>();
    for (let i = 1; i < msgs.length; i++) {
      const m = msgs[i]!;
      if (m.direction !== "OUTBOUND" || !NO_LO_SABE.some((r) => r.test(m.text))) continue;
      const pregunta = [...msgs.slice(0, i)].reverse().find((x) => x.direction === "INBOUND")?.text ?? "";
      const tema = temaDeLaPregunta(pregunta);
      if (!tema || vistos.has(tema)) continue;
      vistos.add(tema);
      const t = temas.get(tema) ?? { veces: 0, ejemplo: recortar(pregunta, 120) };
      t.veces++;
      temas.set(tema, t);
    }
  }
  const hallazgos = [...temas.entries()].map(([tema, v]) => ({ tema, ...v })).sort((a, b) => b.veces - a.veces).slice(0, 3);
  if (!hallazgos.length) return { hallazgos, instruccion: null, resumen: "Las llevó bien: no encontré preguntas que se quedaran sin respuesta." };
  const lista = hallazgos.map((h) => `«${h.tema}»`).join(", ");
  const principal = hallazgos[0]!;
  const resumen =
    principal.veces > 1
      ? `${principal.veces} clientes preguntaron por «${principal.tema}» y el asistente no lo sabía${hallazgos.length > 1 ? ` (también: ${hallazgos.slice(1).map((h) => `«${h.tema}»`).join(", ")})` : ""}.`
      : `Hubo preguntas que el asistente no supo contestar: ${lista}.`;
  return {
    hallazgos,
    resumen: `${resumen} Si me cuentas la respuesta, se la enseño tal cual.`,
    instruccion: `Si un cliente pregunta por ${lista} y ese dato no está en estas instrucciones, no lo inventes: dile que lo consultas con el equipo y deriva la conversación a una persona.`,
  };
}
