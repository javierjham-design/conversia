/**
 * A6 — CUENTA SUSPENDIDA O VIGENCIA VENCIDA: EL BOT YA NO QUEDA MUDO.
 *
 * Antes, en esos dos casos el turno hacía `return` a secas: el cliente final escribía y no recibía
 * NADA, y el dueño no se enteraba de que su bot estaba callado (solo quedaba una fila en
 * `integration_events`, que no mira nadie). Los otros cortes —interruptor de la IA, tope diario,
 * créditos agotados— ya mandaban la frase de respaldo y avisaban; estos dos se habían quedado
 * fuera.
 *
 * Ahora van por el MISMO camino (`pauseAiWithFallback`): una frase al cliente, la conversación
 * pasa a manos de una persona (`aiEnabled = false`, así que el cliente recibe UNA sola frase por
 * conversación y no una por mensaje) y un `ai.escalation` al equipo del negocio.
 *
 * La decisión es pura para poder probarla sin levantar el turno entero.
 */

export interface CorteDeServicio {
  /** Tipo del registro en `integration_events` (los mismos de antes: hay reportes que los leen). */
  tipo: "ai.org_suspended" | "ai.expired";
  /** Texto técnico para el registro. */
  registro: string;
  /** Lo que lee el DUEÑO en el aviso: qué pasó y qué hacer. */
  motivo: string;
}

const SUSPENDIDA = new Set(["SUSPENDED", "CANCELLED"]);

export function corteDeServicio(input: { orgStatus?: string | null; vigente?: boolean | null }): CorteDeServicio | null {
  if (input.orgStatus && SUSPENDIDA.has(input.orgStatus)) {
    return {
      tipo: "ai.org_suspended",
      registro: `IA detenida: organización ${input.orgStatus}`,
      motivo: "Tu cuenta está suspendida y el asistente no respondió: le avisamos al cliente que lo atiende una persona. Regulariza el pago en Cobros para reactivarlo.",
    };
  }
  if (input.vigente === false) {
    return {
      tipo: "ai.expired",
      registro: "IA detenida: vigencia del servicio vencida",
      motivo: "Tu servicio venció y el asistente no respondió: le avisamos al cliente que lo atiende una persona. Renueva en Cobros para reactivarlo.",
    };
  }
  return null;
}
