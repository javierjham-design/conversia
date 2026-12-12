/**
 * SUBIR EL TOPE DE LA RECARGA AUTOMÁTICA PIDE VOLVER A AUTORIZAR (recorrido QA, 12-dic-2026).
 *
 * La pantalla decía «vuelve a marcar la autorización» pero la casilla seguía marcada desde el
 * consentimiento anterior, y Guardar quedaba habilitado: el «sí» dado por un tope valía para
 * cualquier cifra que se escribiera después, y el servidor recibía `consent: true` sin que nadie
 * hubiera marcado nada.
 *
 * Regla: si el tope nuevo pasa del guardado, la casilla que cuenta es la de ESTA edición, que
 * empieza sin marcar. Bajar el tope o dejarlo igual no pide nada.
 */
export interface EstadoDelTope {
  subeElTope: boolean;
  sobreElTecho: boolean;
  /** Lo que muestra la casilla (y lo que se manda como `consent`). */
  casillaMarcada: boolean;
  puedeGuardar: boolean;
}

export function estadoDelTope(input: {
  /** Tope guardado en el servidor; null = todavía no se sabe. */
  topeGuardado: number | null;
  topeNuevo: number;
  /** Techo que acepta el servidor (0 = sin techo conocido). */
  topeMaximo: number;
  /** La casilla general (la del primer consentimiento, o la que ya estaba dada). */
  consent: boolean;
  /** La casilla marcada DESPUÉS de subir el tope, en esta edición. */
  consentEstaEdicion: boolean;
}): EstadoDelTope {
  const subeElTope = input.topeGuardado != null && input.topeNuevo > input.topeGuardado;
  const sobreElTecho = input.topeMaximo > 0 && input.topeNuevo > input.topeMaximo;
  const casillaMarcada = subeElTope ? input.consentEstaEdicion : input.consent;
  return { subeElTope, sobreElTecho, casillaMarcada, puedeGuardar: casillaMarcada && !sobreElTecho };
}
