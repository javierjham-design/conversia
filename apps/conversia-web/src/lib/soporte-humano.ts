/**
 * Textos de soporte del panel, puros para poder probarlos sin un navegador.
 */

/** Por qué no se pudo dejar el mensaje para el equipo, dicho para el dueño. */
export function mensajeDeErrorDeSoporte(status: number | undefined): string {
  if (status === 429) return "Mandaste varios mensajes seguidos. Espera unos minutos y vuelve a intentarlo.";
  if (status === 400) return "Cuéntanos un poco más: con un par de frases basta.";
  if (status === 401) return "Tu sesión venció. Vuelve a entrar y escríbenos de nuevo.";
  return "No se pudo enviar ahora. Revisa tu conexión e inténtalo de nuevo en un momento.";
}

/**
 * Qué dice Convi cuando su turno falla, según el código de la respuesta.
 *
 * M3 — una cuenta SUSPENDIDA recibe 402 en todo lo que escribe, y Convi decía «Reintenta en unos
 * segundos»: el dueño reintentaba una y otra vez algo que no iba a funcionar nunca, sin saber que
 * lo que tenía que hacer era pagar. `accion` es lo que la UI le ofrece como botón.
 */
export function respuestaDeConviCaido(status: number | undefined): { texto: string; accion: "cobros" | "persona" | null } {
  if (status === 429) return { texto: "Vamos un poco rápido 🙏. Espera unos segundos y escríbeme de nuevo.", accion: null };
  if (status === 402) {
    return {
      texto:
        "Tu cuenta está suspendida por un pago pendiente, así que mientras tanto el panel queda en solo lectura y yo no puedo hacer cambios. " +
        "Regulariza el plan en Cobros y vuelvo a ayudarte al tiro; tus datos están intactos. Si ya pagaste y sigue así, avísale al equipo.",
      accion: "cobros",
    };
  }
  if (status === 404 || status === 403) return { texto: "El asistente no está disponible en esta cuenta.", accion: "persona" };
  return {
    texto: "No pude responder en este momento 🙏. Reintenta en unos segundos; si sigue, acá abajo te dejo cómo hablar con una persona del equipo.",
    accion: "persona",
  };
}
