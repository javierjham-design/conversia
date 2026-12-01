/**
 * M3.3 — EL CELULAR DEL REGISTRO. Reglas puras.
 *
 * El teléfono dejó de ser opcional porque es el único camino para rescatar a quien se registra y
 * no avanza: sin él, la mitad de la gente que llega de un anuncio crea la cuenta, se queda
 * trabada conectando WhatsApp y no hay forma de ayudarla. También es lo que sube la calidad de
 * coincidencia del evento de Meta (`ph`) y lo que usa soporte.
 *
 * ## Por qué un celular y no «un teléfono»
 *
 * Un fijo chileno (`+56 2 2345 6789`) pasa cualquier validación de largo y **no sirve para
 * nada de lo anterior**: el rescate por WhatsApp nunca llega y el `ph` del evento no coincide con
 * ningún perfil. Así que para Chile se exige el 9 del móvil. Para los demás países no se puede
 * saber —cada uno tiene sus prefijos móviles y cambian—, y ahí vale cualquier número con código
 * de país: es mejor aceptar uno dudoso que rechazar a un cliente de verdad.
 *
 * ## Guardado en E.164
 *
 * Siempre `+<dígitos>`, sin espacios ni guiones. Es el formato que esperan WhatsApp, Meta y la
 * columna `User.phone`. Guardarlo «como lo escribió la persona» obliga a normalizar en cada
 * lectura, y basta que un sitio se olvide para que el rescate no salga o el evento no coincida.
 */

/** Dígitos del móvil chileno sin código de país: 9 + 8 dígitos. */
const MOVIL_CL = /^9\d{8}$/;

export type MotivoTelefonoInvalido =
  /** No escribió nada. */
  | "falta"
  /** Muy corto para ser un número con código de país. */
  | "corto"
  /** Muy largo: E.164 admite 15 dígitos como máximo. */
  | "largo"
  /** Chile: escribió un fijo, no un celular. */
  | "no_es_celular";

export interface TelefonoDelRegistro {
  /** E.164 listo para guardar: `+56912345678`. */
  e164: string;
}

/**
 * Valida y normaliza el celular del registro. PURA.
 *
 * `pais` es el país elegido en el formulario (ISO-3166 alfa-2) y solo decide **dos** cosas: qué
 * código se antepone cuando la persona no lo escribió, y si se exige el 9 del móvil (solo CL).
 */
export function telefonoDelRegistro(raw: string | null | undefined, pais = "CL"): TelefonoDelRegistro | { error: MotivoTelefonoInvalido } {
  const escrito = String(raw ?? "").trim();
  if (!escrito) return { error: "falta" };
  // El `+` se descarta junto con todo lo que no sea dígito: los paréntesis, los guiones y los
  // espacios con que la gente escribe su número son ruido, no información.
  let digitos = escrito.replace(/[^\d]/g, "");
  if (!digitos) return { error: "falta" };

  const esChile = (pais || "CL").toUpperCase() === "CL";

  if (esChile) {
    // Con el código del país adelante, se quita para mirar el número local.
    const local = digitos.startsWith("56") ? digitos.slice(2) : digitos;
    if (!MOVIL_CL.test(local)) {
      // Un 9 + 8 dígitos es lo único que sirve. Si tiene el largo de un número chileno pero no
      // empieza en 9, es un fijo y se dice con esas palabras.
      if (local.length >= 8 && local.length <= 9) return { error: "no_es_celular" };
      return { error: local.length < 8 ? "corto" : "largo" };
    }
    return { e164: `+56${local}` };
  }

  // Otros países: se exige el código del país (nadie puede adivinarlo) y los límites de E.164.
  if (digitos.length < 8) return { error: "corto" };
  if (digitos.length > 15) return { error: "largo" };
  return { e164: `+${digitos}` };
}

/** El mensaje que ve la persona. En su idioma, diciendo qué arreglar. */
export function explicarTelefonoInvalido(motivo: MotivoTelefonoInvalido): string {
  switch (motivo) {
    case "falta":
      return "Escribe tu celular: es por donde te ayudamos a activar tu asistente.";
    case "corto":
      return "Ese número parece incompleto. Escríbelo con el código de tu país.";
    case "largo":
      return "Ese número tiene más dígitos de los que existen. Revísalo.";
    case "no_es_celular":
      return "Necesitamos un celular con WhatsApp, no un teléfono fijo.";
  }
}

/**
 * El texto EXACTO del consentimiento de WhatsApp, y su versión.
 *
 * Se guarda el texto, no un booleano: ante un reclamo lo que vale es qué decía la casilla que la
 * persona marcó, y el texto cambia con el tiempo. La versión permite saber cuál leyó cada uno sin
 * tener que comparar cadenas.
 */
export const TEXTO_CONSENTIMIENTO_WHATSAPP =
  "Acepto que Conversia me contacte por WhatsApp para ayudarme a activar mi asistente.";
export const VERSION_CONSENTIMIENTO_WHATSAPP = 1;
