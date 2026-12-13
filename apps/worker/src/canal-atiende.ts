/**
 * UN CANAL INACTIVO O EN ERROR NO RESPONDE NI COBRA (prelanzamiento, 12-dic-2026).
 *
 * La ingesta tomaba el canal sin mirar su estado y el turno del agente usaba `defaultAgentId`
 * sin preguntar si el canal seguía activo: después de desautorizar la app en Meta (el canal queda
 * `inactive`) o de apagarlo a mano, el asistente seguía contestando y cobrando créditos.
 *
 * Regla: solo un canal `active` atiende. Sin canal (conversaciones viejas, simulador) no hay nada
 * que mirar y se atiende como siempre. El mensaje del cliente se guarda SIEMPRE: lo que cambia es
 * que nadie le responde solo, y la conversación queda pendiente para una persona.
 */
export function canalAtiende(status: string | null | undefined): boolean {
  return status == null || status === "active";
}

/** Estado de la conversación al recibir un mensaje por un canal que no atiende: pendiente. */
export function estadoAlRecibir(canalStatus: string | null | undefined, estadoActual: string): string {
  if (canalAtiende(canalStatus)) return estadoActual;
  return estadoActual === "OPEN" ? "PENDING" : estadoActual;
}
