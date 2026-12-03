/**
 * CUÁNDO SE ESCALA, Y QUÉ SE DICE AL HACERLO — regla pura.
 *
 * Lo que había antes era un comodín repetido en tres lugares del prompt: «si no puedes
 * resolver, escala». Con esa instrucción y sin herramientas para actuar, el modelo escalaba
 * TODO — incluida una cuenta vencida, que se resuelve con un botón de pago. Y lo peor es que
 * el mensaje era falso: `escalarAHumano` no le avisaba a nadie. «He informado tu caso al
 * equipo» era, literalmente, una frase.
 *
 * Ahora la lista es CERRADA. Cinco motivos, y nada más. Si algo no está acá, Convi lo
 * resuelve o lo intenta; no se rinde.
 */

export const MOTIVOS_DE_ESCALAMIENTO = [
  /** Trámite de Meta que solo puede hacer el dueño con su documentación. */
  "verificacion_meta",
  /** La cuenta de WhatsApp quedó restringida o hay que apelar. */
  "restriccion_whatsapp",
  /** Un cobro en disputa o una devolución: toca plata ajena. */
  "disputa_de_cobro",
  /** Algo nuestro quedó mal: pago registrado sin suscripción, 5xx repetido de una tool. */
  "inconsistencia_interna",
  /** Lo pidió el cliente con todas sus letras. */
  "pidio_una_persona",
  /**
   * Quiere dar de baja su PLAN de Conversia. La promesa pública es «nos escribes y damos de baja
   * tu plan», así que la baja la confirma una persona. Caso real con IA (3-dic-2026): «quiero dar
   * de baja el servicio» se entendió como borrar un servicio del catálogo, y el dueño se quedó
   * sin la única salida que le prometimos.
   */
  "baja_del_plan",
] as const;

export type MotivoDeEscalamiento = (typeof MOTIVOS_DE_ESCALAMIENTO)[number];

export function esMotivoValido(m: string): m is MotivoDeEscalamiento {
  return (MOTIVOS_DE_ESCALAMIENTO as readonly string[]).includes(m);
}

/** Cómo se le explica cada motivo al dueño. Sin culpar al cliente y sin jerga. */
export const TEXTO_DEL_MOTIVO: Record<MotivoDeEscalamiento, string> = {
  verificacion_meta: "Meta pide verificar tu negocio y ese trámite lo tiene que hacer una persona del equipo contigo.",
  restriccion_whatsapp: "Tu cuenta de WhatsApp tiene una restricción de Meta y hay que apelarla.",
  disputa_de_cobro: "Es un tema de un cobro y lo revisa una persona del equipo.",
  inconsistencia_interna: "Encontré algo que está mal de nuestro lado, no tuyo.",
  pidio_una_persona: "Te comunico con una persona del equipo.",
  // Lo que dice la página pública, sin agregar nada: no hay contrato ni plazo mínimo, la cuenta
  // sigue activa hasta el fin de lo ya pagado y no se cobra nada más. Y sin afirmar que YA está
  // dada de baja: la confirma una persona del equipo.
  baja_del_plan:
    "Le pedí al equipo que dé de baja tu plan. No hay contrato ni plazo mínimo: desde que lo confirmen, tu plan deja de renovarse, tu cuenta sigue activa hasta el fin del período que ya pagaste y no se te cobra nada más.",
};

/**
 * Cómo se ve cada motivo en la bandeja del equipo. Es también el ASUNTO del ticket, y con eso
 * se reconoce un segundo escalamiento por lo mismo: se suma al caso abierto en vez de abrir
 * otro con otro código.
 */
export const TITULO_DEL_MOTIVO: Record<MotivoDeEscalamiento, string> = {
  verificacion_meta: "Verificación del negocio en Meta",
  restriccion_whatsapp: "Restricción de la cuenta de WhatsApp",
  disputa_de_cobro: "Disputa o devolución de un cobro",
  inconsistencia_interna: "Algo quedó mal de nuestro lado",
  pidio_una_persona: "Pidió hablar con una persona",
  baja_del_plan: "Pidió dar de baja su plan",
};

/**
 * Motivos que NO exigen haber diagnosticado antes: el cliente pidió algo concreto con sus
 * palabras y no hay nada que revisar primero. Para todo lo demás, escalar sin mirar nada es
 * rendirse con otro nombre.
 */
export const MOTIVOS_SIN_DIAGNOSTICO: readonly MotivoDeEscalamiento[] = ["pidio_una_persona", "baja_del_plan"];

/** Asunto del ticket que abre Convi (lo distingue en la bandeja de los del formulario). */
export function asuntoDeEscalamiento(m: MotivoDeEscalamiento): string {
  return `Convi · ${TITULO_DEL_MOTIVO[m]}`;
}

/**
 * Qué tan urgente es para la cola de excepciones. Una verificación de Meta es un trámite con
 * fecha; los demás son alguien esperando, y la mitad con plata o el WhatsApp de por medio. Una
 * baja también es `critical`: si el equipo no la procesa antes de la renovación, se le cobra a
 * alguien que pidió no seguir — y eso termina en un contracargo.
 */
export function severidadDelMotivo(m: MotivoDeEscalamiento): "critical" | "warning" {
  return m === "verificacion_meta" ? "warning" : "critical";
}

export interface EntradaDeEscalamiento {
  motivo: string;
  /** Las tools que Convi ya ejecutó en este hilo. */
  consultado: string[];
}

export interface DecisionDeEscalamiento {
  escala: boolean;
  /** Por qué NO, cuando no escala. Es lo que Convi tiene que hacer en vez de escalar. */
  enVezDe: string | null;
  motivo: MotivoDeEscalamiento | null;
}

/**
 * ¿Corresponde escalar?
 *
 * Dos condiciones. La primera es la lista cerrada. La segunda es que **Convi haya mirado
 * algo antes**: escalar sin haber ejecutado ni una herramienta de diagnóstico es exactamente
 * el comportamiento viejo —rendirse— con un nombre nuevo. Las excepciones son que el cliente
 * pida una persona o que pida dar de baja su plan (`MOTIVOS_SIN_DIAGNOSTICO`): ahí no hay nada
 * que diagnosticar, lo pidió y punto.
 */
export function decidirEscalamiento(e: EntradaDeEscalamiento): DecisionDeEscalamiento {
  const m = (e.motivo ?? "").trim();
  if (!esMotivoValido(m)) {
    return {
      escala: false,
      enVezDe:
        "Eso no se escala: resuélvelo con las herramientas que tienes. Si no diste con la causa, usa primero las de diagnóstico (estadoDeCuenta, porQueNoRespondioElBot, probarCanal).",
      motivo: null,
    };
  }
  if (!MOTIVOS_SIN_DIAGNOSTICO.includes(m) && e.consultado.length === 0) {
    return {
      escala: false,
      enVezDe:
        // Ronda 5 de la prueba funcional (3-dic-2026): con «me cobraron dos veces», Convi miró el
        // historial y después le PREGUNTÓ al dueño si quería que lo escalara, especulando sobre la
        // causa. Diagnosticar es para contar qué se encontró, no para dejar el caso a medias.
        "Antes de escalar tienes que haber mirado algo: ejecuta al menos una herramienta de diagnóstico (si es un cobro, verHistorialDeCobros) y, en esta MISMA respuesta, vuelve a llamar escalarAHumano contando qué encontraste. No le preguntes al dueño si quiere que lo escales ni adivines la causa.",
      motivo: null,
    };
  }
  return { escala: true, enVezDe: null, motivo: m };
}

/**
 * El mensaje que recibe el dueño al escalar.
 *
 * Tiene que decir tres cosas, y las tres importan: **qué intenté**, **qué encontré** y **qué
 * sigue pasando mientras tanto**. Un «lo derivé al equipo» a secas deja al dueño sin saber si
 * alguien va a mirarlo, cuándo, ni qué hacer entretanto — que es justo la sensación que
 * queremos eliminar.
 */
export function mensajeDeEscalamiento(input: {
  motivo: MotivoDeEscalamiento;
  codigo: string;
  consultado: string[];
  /** Plazo de respuesta, de `platform_settings.support.sla`. Nunca escrito a mano. */
  sla: string | null;
  /** El código es el de un caso que YA estaba abierto por lo mismo: se sumó ahí. */
  reutilizado?: boolean;
  /**
   * ¿El aviso le llegó a alguien del equipo por al menos un canal? Si no, no se promete un
   * plazo: prometer «te respondemos en X» sin que nadie se haya enterado es la frase falsa que
   * este módulo existe para no decir. Por omisión true, para no cambiarle el texto a quien no
   * lo pasa.
   */
  equipoAvisado?: boolean;
}): string {
  const partes: string[] = [TEXTO_DEL_MOTIVO[input.motivo]];
  if (input.consultado.length) {
    partes.push(`Ya revisé ${input.consultado.slice(0, 3).join(", ")}.`);
  }
  partes.push(
    input.reutilizado
      ? `Lo sumé a tu caso abierto, el ${input.codigo}, para que lo vea la misma persona.`
      : `Lo dejé con el equipo con el código ${input.codigo}.`,
  );
  if (input.equipoAvisado === false) {
    partes.push("Quedó registrado, pero ahora mismo no pude confirmar que el aviso le llegó al equipo: si es urgente, pídemelo de nuevo en unos minutos.");
  } else if (input.sla) {
    partes.push(input.sla);
  }
  // DÓNDE le llega la respuesta, y solo canales que existen: la respuesta que el equipo escribe
  // en la consola se agrega a ESTA conversación con Convi y deja un aviso en su campana.
  partes.push("La respuesta del equipo te llega acá mismo, en esta conversación, apenas haya novedad, y te aviso también en la campana de avisos.");
  return partes.join(" ");
}

/**
 * Plazo por defecto si `platform_settings.support.sla` no está configurado.
 *
 * Sin un número de horas a propósito: decía «normalmente en menos de 4 horas» cuando del otro
 * lado no había nadie avisado. Un plazo concreto lo fija quien se compromete a cumplirlo, en
 * `platform_settings.support.sla`.
 */
export const SLA_POR_DEFECTO = "Una persona del equipo lo revisa en horario hábil.";
