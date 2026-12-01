/**
 * M5 — LOS CORREOS DEL CICLO DE VIDA. Reglas puras.
 *
 * Alguien llega de un anuncio, crea su cuenta, arma su bot… y se queda a mitad de camino. No
 * porque el producto no sirva: porque conectar WhatsApp es el paso difícil y nadie le volvió a
 * hablar. Estos siete correos son lo único que acompaña ese tramo, y la diferencia entre una
 * cuenta que activa y una que se olvida.
 *
 * ## Tres decisiones que no se ven en el código
 *
 * **Uno por vez, y el más urgente primero.** Alguien que lleva 6 días sin conectar WhatsApp
 * cumple las condiciones de tres correos a la vez. Mandar los tres el mismo día es la forma más
 * rápida de que marque «spam», y entonces se pierden también los que sí importaban. El orden es
 * por lo que está en juego ahora, no por la fecha.
 *
 * **Cada correo se manda UNA vez por cuenta.** El sello va por organización y tipo. Sin él, el
 * ciclo corre cada hora y manda el mismo correo 24 veces al día.
 *
 * **El texto habla del rubro.** A una clínica se le habla de *pacientes* y *citas*; a una
 * barbería, de *clientes* y *reservas*. No es cosmética: un correo que le habla a un barbero de
 * «sus pacientes» dice, con total claridad, que esto no fue escrito para él.
 */

/** Los correos del ciclo. El orden de esta lista NO decide nada: lo decide `decidirCorreo`. */
export const CORREOS_DEL_CICLO = [
  /** Al registrarse: bienvenida y el siguiente paso. */
  "bienvenida",
  /** 24 h después, si todavía no conectó WhatsApp. */
  "sin_whatsapp",
  /** Su bot contestó su primer mensaje de verdad. */
  "bot_activo",
  /** Día 5 de la prueba: le quedan 2. */
  "dia_5",
  /** La prueba venció y el asistente quedó en pausa. */
  "prueba_vencida",
] as const;

export type CorreoDelCiclo = (typeof CORREOS_DEL_CICLO)[number];

/**
 * M5 — EL GENERADOR ABANDONADO: armó su bot en `/crear` y no se registró.
 *
 * Dos recordatorios, a las 2 h y a las 48 h. Son los dos momentos que funcionan: el primero
 * porque todavía se acuerda de lo que vio en el simulador, y el segundo porque ya pasó un día de
 * trabajo y volvió a acordarse del problema que lo trajo.
 *
 * Se decide por lo YA ENVIADO y no por una ventana de tiempo. Una ventana («entre 2 y 3 horas»)
 * manda dos veces si el ciclo corre dos veces en ese rango, y no manda NUNCA si el proceso
 * estuvo caído justo esa hora.
 *
 * El de 48 h se evalúa primero: un borrador de tres días no tiene que recibir los dos correos
 * seguidos, le toca el último.
 */
export const HITOS_DEL_BORRADOR = [
  { clave: "48h" as const, horas: 48 },
  { clave: "2h" as const, horas: 2 },
];

export type HitoDelBorrador = (typeof HITOS_DEL_BORRADOR)[number]["clave"];

export function recordatorioDelBorrador(input: {
  creadoEn: Date;
  ahora: Date;
  /** Hitos ya enviados a ese correo. */
  enviados: readonly string[];
  /** Se registró: el borrador ya se materializó y no hay nada que recuperar. */
  materializado: boolean;
  /** Dejó correo. Sin correo no hay a quién escribirle. */
  tieneCorreo: boolean;
  /** El borrador venció (72 h): el enlace ya no sirve, así que el correo tampoco. */
  vencido: boolean;
}): HitoDelBorrador | null {
  if (input.materializado || !input.tieneCorreo || input.vencido) return null;
  const horas = (input.ahora.getTime() - input.creadoEn.getTime()) / 3_600_000;
  for (const h of HITOS_DEL_BORRADOR) {
    if (horas >= h.horas && !input.enviados.includes(h.clave)) return h.clave;
  }
  return null;
}

/**
 * El correo del generador abandonado. PURO.
 *
 * El enlace lleva al borrador, no al registro: lo que hace volver es ver su propio asistente
 * contestando, no un formulario.
 */
export function redactarCorreoDelBorrador(
  hito: HitoDelBorrador,
  d: { nombreDelNegocio: string; palabras: PalabrasDelRubro; urlBorrador: string; urlBaja: string },
): { asunto: string; cuerpo: string } {
  const contactos = d.palabras.contactos.toLowerCase();
  if (hito === "2h") {
    return {
      asunto: `Tu asistente de ${d.nombreDelNegocio} te está esperando`,
      cuerpo:
        `<p>Armaste el asistente de ${d.nombreDelNegocio} y quedó guardado. Te dejo el enlace para ` +
        `que no lo pierdas:</p>` +
        `<p><a href="${d.urlBorrador}">Ver mi asistente</a></p>` +
        `<p>Puedes seguir probándolo ahí mismo, y cuando quieras lo dejas atendiendo a tus ${contactos} ` +
        `por WhatsApp.</p>`,
    };
  }
  return {
    asunto: "Tu asistente sigue guardado (por poco tiempo)",
    cuerpo:
      `<p>El asistente que armaste para ${d.nombreDelNegocio} sigue ahí, pero el enlace del borrador ` +
      `vence pronto.</p>` +
      `<p>Si lo dejas andando, empieza a contestarles a tus ${contactos} aunque tú estés ocupado — ` +
      `incluso de noche y los fines de semana.</p>` +
      `<p><a href="${d.urlBorrador}">Retomar mi asistente</a></p>`,
  };
}

/** Lo que hace falta saber de una cuenta para decidir. Todo opcional: se decide con lo que haya. */
export interface EstadoDeLaCuenta {
  /** Cuándo se registró. */
  creadaEn: Date;
  /** Cuándo arrancó la prueba (`settings.conversia.trialStartedAt`). */
  pruebaDesde?: Date | null;
  /** Días que dura la prueba, del plan. */
  diasDePrueba?: number | null;
  /** ¿Tiene al menos un canal de WhatsApp conectado? */
  whatsappConectado: boolean;
  /** ¿Su bot ya contestó un mensaje real? */
  botRespondio: boolean;
  /** ¿Ya activó un plan de pago? Si pagó, el ciclo de la prueba no le corresponde. */
  planActivo: boolean;
  /** ¿La prueba quedó pausada por plazo o por saldo? */
  pausada: boolean;
  /** Correos del ciclo ya enviados a esta cuenta. */
  yaEnviados: readonly string[];
  /** Se dio de baja de los correos no transaccionales. */
  dadoDeBaja: boolean;
  ahora: Date;
}

const HORA_MS = 3_600_000;
const DIA_MS = 24 * HORA_MS;

/** Horas que se esperan antes de insistir con WhatsApp. */
export const HORAS_SIN_WHATSAPP = 24;
/** Día de la prueba en que se avisa que quedan dos. */
export const DIA_DEL_AVISO = 5;

/**
 * ¿Qué correo del ciclo corresponde AHORA? `null` si ninguno. PURA.
 *
 * El orden de las guardas es la decisión de producto:
 *
 *  1. **La baja manda sobre todo.** Quien pidió no recibir más no recibe, ni «uno último».
 *  2. **La bienvenida primero**, aunque ya cumpla otras condiciones: es el correo que explica
 *     qué sigue, y los demás no se entienden sin él.
 *  3. **La prueba vencida antes que el día 5**, porque si ya venció, «te quedan 2 días» es
 *     mentira — y una mentira en un correo automático es peor que el silencio.
 *  4. **«Bot activo» antes que los de la prueba**: es la única buena noticia de la serie y el
 *     mejor momento para pedir la tarjeta. Mezclarla con un recordatorio de vencimiento la
 *     convierte en un cobro.
 *  5. **«Sin WhatsApp» al final**: es el que se puede repetir con otro texto más adelante, y el
 *     menos urgente de todos los que quedan.
 */
export function decidirCorreo(e: EstadoDeLaCuenta): CorreoDelCiclo | null {
  if (e.dadoDeBaja) return null;
  const falta = (c: CorreoDelCiclo) => !e.yaEnviados.includes(c);

  if (falta("bienvenida")) return "bienvenida";

  // Quien ya paga no está en el ciclo de la prueba: recibirlo sería decirle que se le acaba algo
  // que ya compró.
  if (!e.planActivo) {
    const dias = diaDeLaPrueba(e);
    if (falta("prueba_vencida") && (e.pausada || (dias !== null && dias >= (e.diasDePrueba ?? 7)))) {
      return "prueba_vencida";
    }
    if (falta("bot_activo") && e.botRespondio) return "bot_activo";
    if (falta("dia_5") && dias !== null && dias >= DIA_DEL_AVISO && dias < (e.diasDePrueba ?? 7)) {
      return "dia_5";
    }
  } else if (falta("bot_activo") && e.botRespondio) {
    // La buena noticia se manda igual a quien ya pagó: es la confirmación de que funciona.
    return "bot_activo";
  }

  if (falta("sin_whatsapp") && !e.whatsappConectado && e.ahora.getTime() - e.creadaEn.getTime() >= HORAS_SIN_WHATSAPP * HORA_MS) {
    return "sin_whatsapp";
  }
  return null;
}

/** En qué día de la prueba va (0 = el primero). `null` si la prueba no arrancó. */
export function diaDeLaPrueba(e: Pick<EstadoDeLaCuenta, "pruebaDesde" | "ahora">): number | null {
  if (!e.pruebaDesde) return null;
  const t = e.pruebaDesde.getTime();
  if (!Number.isFinite(t)) return null;
  return Math.floor((e.ahora.getTime() - t) / DIA_MS);
}

/** ¿Este correo es transaccional? Los que no, llevan link de baja. */
export function esTransaccional(c: CorreoDelCiclo): boolean {
  // Solo la bienvenida: es la respuesta a un acto de la persona (crear la cuenta) y contiene lo
  // que necesita para usar lo que acaba de contratar. Los demás son nuestros: nosotros decidimos
  // mandarlos, así que llevan baja.
  return c === "bienvenida";
}

// ─────────────────────────── El texto, por rubro ───────────────────────────

/** Palabras del rubro. Vienen del catálogo (`INDUSTRIES[].vocab`), nunca escritas en el correo. */
export interface PalabrasDelRubro {
  /** «Cliente» / «Paciente». */
  contacto: string;
  /** «Clientes» / «Pacientes». */
  contactos: string;
  /** «Reserva» / «Cita» / «Sesión». */
  cita: string;
  /** «Reservas» / «Citas» / «Sesiones». */
  citas: string;
}

export const PALABRAS_POR_DEFECTO: PalabrasDelRubro = {
  contacto: "cliente",
  contactos: "clientes",
  cita: "reserva",
  citas: "reservas",
};

/** Lo que el correo necesita saber además del rubro. */
export interface DatosDelCorreo {
  nombreDelNegocio: string;
  palabras: PalabrasDelRubro;
  /** Días que le quedan de prueba, cuando aplica. */
  diasRestantes?: number | null;
  /** Lo que hizo su asistente, para el correo del día 5. */
  respondidos?: number | null;
  agendadas?: number | null;
  /** Enlaces ya armados por quien manda (dependen de la marca). */
  urlCanales: string;
  urlCobros: string;
  /** Link de baja. Obligatorio en los no transaccionales. */
  urlBaja?: string | null;
}

/** El asunto y el cuerpo de un correo del ciclo. PURO: ni fechas ni enlaces inventados. */
export function redactarCorreo(c: CorreoDelCiclo, d: DatosDelCorreo): { asunto: string; cuerpo: string } {
  const p = d.palabras;
  const minus = (s: string) => s.toLowerCase();
  switch (c) {
    case "bienvenida":
      return {
        asunto: `Tu asistente de ${d.nombreDelNegocio} está listo`,
        cuerpo:
          `<p>Tu cuenta quedó creada y tu asistente ya está armado.</p>` +
          `<p><b>Tu siguiente paso es conectar tu WhatsApp.</b> Es lo único que falta para que empiece a ` +
          `atender a tus ${minus(p.contactos)} de verdad, y toma unos minutos.</p>` +
          (d.diasRestantes != null
            ? `<p>Tu prueba dura ${d.diasRestantes} días, así que vale la pena dejarlo andando hoy y ` +
              `aprovecharla completa.</p>`
            : "") +
          `<p><a href="${d.urlCanales}">Conectar mi WhatsApp</a></p>`,
      };
    case "sin_whatsapp":
      return {
        asunto: "Puedes usar el mismo número que ya tienes",
        cuerpo:
          `<p>Vi que tu asistente todavía no está conectado. La duda más común es esta: <b>sí, puedes usar ` +
          `el número que ya usas</b>, con tus chats y tus contactos tal como están. No hay que cambiar de ` +
          `número ni avisarle a nadie.</p>` +
          `<p>Se llama coexistencia: tu WhatsApp sigue funcionando en tu teléfono y el asistente contesta ` +
          `cuando tú no puedes.</p>` +
          `<p><a href="${d.urlCanales}">Conectar mi número</a></p>` +
          `<p>Si se te complica, escríbele a Convi desde el panel: te acompaña paso a paso.</p>`,
      };
    case "bot_activo":
      return {
        asunto: "Tu asistente respondió su primer mensaje",
        cuerpo:
          `<p>Funcionó: tu asistente acaba de contestarle a un ${minus(p.contacto)} por WhatsApp.</p>` +
          `<p>De aquí en adelante atiende solo, también cuando tú no estás. Para que no se corte, ` +
          `<b>activa tu plan con una tarjeta de crédito</b>: así puedes dejar la recarga automática y no ` +
          `te quedas sin créditos a mitad de una conversación.</p>` +
          `<p><a href="${d.urlCobros}">Activar mi plan</a></p>`,
      };
    case "dia_5":
      return {
        asunto: `Te quedan ${d.diasRestantes ?? 2} días de prueba`,
        cuerpo:
          `<p>Esto es lo que hizo tu asistente en ${d.nombreDelNegocio}:</p>` +
          `<ul>` +
          (d.respondidos != null ? `<li><b>${d.respondidos}</b> mensaje(s) respondido(s)</li>` : "") +
          (d.agendadas != null ? `<li><b>${d.agendadas}</b> ${minus(d.agendadas === 1 ? p.cita : p.citas)} agendada(s)</li>` : "") +
          `</ul>` +
          `<p>Te quedan ${d.diasRestantes ?? 2} días de prueba. Si activas tu plan antes, no se detiene ` +
          `ni un día.</p>` +
          `<p><a href="${d.urlCobros}">Activar mi plan</a></p>`,
      };
    case "prueba_vencida":
      return {
        asunto: "Tu asistente está en pausa",
        cuerpo:
          `<p>Se cumplió tu prueba y tu asistente quedó en pausa.</p>` +
          `<p><b>No perdiste nada.</b> Todo lo que configuraste sigue ahí —tus servicios, tus horarios, lo ` +
          `que le enseñaste— y los mensajes de tus ${minus(p.contactos)} siguen llegando a tu Bandeja para ` +
          `que los contestes tú.</p>` +
          `<p>Cuando actives tu plan vuelve a atender al tiro, con todo lo que ya tenía.</p>` +
          `<p><a href="${d.urlCobros}">Activar mi plan</a></p>`,
      };
  }
}

/**
 * El pie del correo. Los no transaccionales llevan baja; los transaccionales, no.
 *
 * Devuelve `null` si falta el enlace en un correo que lo necesita: quien llama debe NO enviar.
 * Un correo de marketing sin link de baja es un problema legal, y mandarlo «esta vez» sin él es
 * exactamente cómo se termina en una lista de bloqueo.
 */
export function pieDelCorreo(c: CorreoDelCiclo, urlBaja?: string | null): string | null {
  if (esTransaccional(c)) return "";
  if (!urlBaja) return null;
  return (
    `<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">` +
    `<p style="font-size:12px;color:#64748b">Si no quieres recibir estos correos, ` +
    `<a href="${urlBaja}" style="color:#64748b">dalos de baja acá</a>. ` +
    `Los avisos de tu cuenta y tus cobros te van a llegar igual.</p>`
  );
}
