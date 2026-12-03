/**
 * Abre el Asistente Conversia (la burbuja del Bloque B) con un contexto opcional.
 *
 * Usa un "handshake" con un evento CANCELABLE: si la burbuja está montada y la cuenta es
 * elegible, su listener llama `preventDefault()` y el evento queda "tomado" → no hacemos nada
 * más. Si NADIE lo toma (p. ej. una cuenta de otra marca que entró por error a conversia-web y
 * no tiene asistente), caemos a un canal de soporte humano, para que el dueño nunca se quede sin
 * salida ni vea un error crudo. Así el botón "Pedir ayuda al asistente" siempre hace algo útil.
 */
export function openAssistant(detail?: { topic?: string; context?: string }): void {
  let handled = false;
  try {
    const ev = new CustomEvent("conversia:assistant:open", { detail: detail ?? {}, cancelable: true });
    // dispatchEvent devuelve false si algún listener llamó preventDefault() = la burbuja lo tomó.
    handled = window.dispatchEvent(ev) === false;
  } catch {
    /* noop */
  }
  if (handled) return;

  // Fallback: no hay asistente disponible en esta cuenta → una persona de verdad.
  abrirSoporteHumano(detail?.context);
}

/** Nombre del evento que abre el formulario de soporte dentro del panel (`SoporteHumano`). */
export const EVENTO_SOPORTE = "conversia:soporte:abrir";

/**
 * CÓMO ALCANZAR A UNA PERSONA cuando Convi no puede responder.
 *
 * Existe porque el mensaje de respaldo decía "escríbele a soporte"… dentro de la ventana que ES
 * el soporte. Quien lo leía quedaba sin ninguna salida: ni un número, ni un correo, ni un botón.
 * Un callejón sin salida justo en el momento en que algo ya falló.
 *
 * SIEMPRE devuelve un canal que FUNCIONA:
 *  - WhatsApp, si `NEXT_PUBLIC_SUPPORT_WHATSAPP` está configurado.
 *  - Si no, el FORMULARIO de soporte dentro del panel (`POST /support`), que deja un ticket con
 *    código en la consola del equipo, y cuya respuesta le llega al dueño en su conversación con
 *    Convi y en su campana.
 *
 * Antes el respaldo era `mailto:soporte@conversia.cl`, y conversia.cl NO tiene registro MX: ese
 * correo rebotaba. Un botón de ayuda que manda a un buzón que no existe es peor que no tenerlo,
 * porque el dueño cree que pidió ayuda.
 */
export type CanalDeSoporte =
  | { canal: "whatsapp"; url: string; etiqueta: string }
  | { canal: "ticket"; url: null; etiqueta: string };

export function contactoDeSoporte(contexto?: string): CanalDeSoporte {
  const wa = (process.env.NEXT_PUBLIC_SUPPORT_WHATSAPP ?? "").replace(/\D/g, "");
  const msg = contexto ? `Hola, necesito ayuda: ${contexto}` : "Hola, vengo del panel de Conversia y necesito ayuda";
  if (wa) {
    return { canal: "whatsapp", url: `https://wa.me/${wa}?text=${encodeURIComponent(msg)}`, etiqueta: "Escribir a soporte por WhatsApp" };
  }
  return { canal: "ticket", url: null, etiqueta: "Dejarle un mensaje al equipo" };
}

/**
 * Lleva al dueño a una persona por el canal que haya: abre WhatsApp, o el formulario del panel.
 * `contexto` viaja precargado para que no tenga que volver a contar qué pasó.
 */
export function abrirSoporteHumano(contexto?: string): void {
  const c = contactoDeSoporte(contexto);
  if (c.canal === "whatsapp") {
    try {
      window.open(c.url, "_blank", "noopener");
    } catch {
      /* noop */
    }
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(EVENTO_SOPORTE, { detail: { contexto: contexto ?? "" } }));
  } catch {
    /* noop */
  }
}
