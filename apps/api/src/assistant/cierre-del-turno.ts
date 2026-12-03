/**
 * QUÉ SE LE DICE AL DUEÑO CUANDO EL TURNO NO TERMINÓ BIEN — reglas puras.
 *
 * Dos huecos que esto cierra:
 *
 *  - M1: si una herramienta fallaba DOS VECES igual, o se acababan las 12 rondas, Convi
 *    contestaba «Estoy aquí para ayudarte con tu asistente. ¿Qué necesitas?». Para el dueño eso
 *    es Convi ignorando lo que le pidió. Lo que corresponde es decir QUÉ falló y ofrecer una
 *    persona (una herramienta que falla dos veces igual está en la lista cerrada de escalamiento).
 *  - M8: al confirmar una acción, el error salía crudo: «No pude completarlo: Invalid
 *    `prisma.service.update()` invocation… Record to update not found.», en inglés y con el
 *    nombre de una tabla.
 */

/** Las herramientas que SON el camino a una persona del equipo. */
const HERRAMIENTAS_DEL_EQUIPO = new Set(["escalarAHumano", "responderAlEquipo"]);

/** Respuesta genérica de siempre, para un turno que terminó sin texto pero sin fallar. */
export const RESPUESTA_VACIA = "Estoy aquí para ayudarte con tu asistente. ¿Qué necesitas?";

/** `probarCanal` → «probar canal». Sin una tabla a mano que se desactualice. */
export function nombreLegible(herramienta: string): string {
  return herramienta
    .replace(/([a-záéíóúñ])([A-ZÁÉÍÓÚÑ])/g, "$1 $2")
    // «ACanal» → «A Canal»: una mayúscula suelta antes de otra palabra es una palabra.
    .replace(/([A-ZÁÉÍÓÚÑ])([A-ZÁÉÍÓÚÑ][a-záéíóúñ])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .trim();
}

/**
 * ¿Este texto se le puede mostrar a una persona tal cual? Los errores de nuestras pantallas
 * vienen en castellano y dicen algo útil («Tu tarjeta fue rechazada»); los de la base o de la
 * red vienen en inglés y con piezas internas, y esos NO se muestran.
 */
export function pareceTextoParaPersonas(s: string | null | undefined): boolean {
  const t = (s ?? "").trim();
  if (t.length < 3 || t.length > 240 || t.includes("\n")) return false;
  if (/prisma|invocation|\bP\d{4}\b|ECONN|ETIMEDOUT|ENOTFOUND|TypeError|ReferenceError|SyntaxError|undefined|\bnull\b|Cannot read|is not a function|status code|Request failed|fetch failed|stack|socket|timeout|internal server/i.test(t)) {
    return false;
  }
  return /[áéíóúñ¿¡]|\b(no|tu|la|el|los|las|de|que|para|con|por|una|un|ya|está|esta)\b/i.test(t);
}

/**
 * M8 — el error de una acción confirmada, dicho para el dueño.
 *
 * Lo útil se conserva: un rechazo de la tarjeta o un tope ya alcanzado los dicen nuestras propias
 * pantallas en castellano, y el dueño puede hacer algo con eso. Lo técnico se traduce o se
 * cambia por una frase honesta; el detalle crudo va al log, que es donde sirve.
 */
export function mensajeDeErrorParaElDueno(e: unknown): string {
  const err = e as { code?: unknown; message?: unknown; getStatus?: () => number; getResponse?: () => unknown } | null;
  const code = typeof err?.code === "string" ? err.code : null;
  if (code === "P2025") return "No pude completarlo: eso ya no existe. Puede que lo hayan cambiado o borrado desde otra pantalla; revísalo y me dices.";
  if (code === "P2002") return "No pude completarlo: ya existe algo igual, así que no lo dupliqué.";
  if (code === "P2003") return "No pude completarlo: está en uso por otra cosa, así que no se puede quitar así.";

  // Errores de nuestras pantallas (HttpException de Nest): el mensaje lo escribimos nosotros.
  let texto: string | null = null;
  if (typeof err?.getResponse === "function") {
    const r = err.getResponse() as { message?: unknown } | string;
    const m = typeof r === "string" ? r : r?.message;
    texto = Array.isArray(m) ? m.join(". ") : typeof m === "string" ? m : null;
  }
  if (!texto && typeof err?.message === "string") texto = err.message;
  if (texto && pareceTextoParaPersonas(texto)) return `No pude completarlo: ${texto.trim().replace(/\.$/, "")}.`;
  return "No pude completarlo por un problema de nuestro lado, no tuyo. Inténtalo de nuevo en un rato; si sigue igual, pídeme hablar con una persona del equipo.";
}

/**
 * M1 — el texto final de un turno, según cómo terminó.
 *
 * `reply` es lo último que escribió el modelo. Cuando el turno se cortó por fallos o por rondas,
 * ese texto es casi siempre el PREÁMBULO de una herramienta («déjame revisar tu canal…»), que
 * leído como respuesta final promete algo que no pasó. Por eso en esos dos casos manda la regla.
 */
export function respuestaDeCierre(input: {
  reply: string;
  /** La misma herramienta falló dos veces con el mismo error. */
  cortarPorFallos: boolean;
  ultimoFallo: { herramienta: string; error: string } | null;
  /** Se usaron todas las rondas sin llegar a una respuesta final. */
  agotoRondas: boolean;
  consultado: string[];
}): { texto: string; ofrecerPersona: boolean } {
  if (input.cortarPorFallos && input.ultimoFallo && HERRAMIENTAS_DEL_EQUIPO.has(input.ultimoFallo.herramienta)) {
    // Lo que falló ES el camino a una persona: ofrecer «dime "sí, con una persona" y abro el
    // caso» es ofrecer otra vez lo que acaba de fallar (prueba funcional del 3-dic-2026: el dueño
    // lo pidió, falló dos veces, y Convi le volvió a pedir que dijera «sí, con una persona»). Se
    // lo manda al botón de soporte del panel, que llega al equipo sin pasar por Convi.
    return {
      texto:
        "Intenté dejar tu mensaje con el equipo dos veces y no se pudo guardar. No es algo que tengas que arreglar tú. " +
        "Usa el botón de aquí abajo para hablar con una persona: ese camino le llega al equipo sin pasar por mí.",
      ofrecerPersona: true,
    };
  }
  if (input.cortarPorFallos && input.ultimoFallo) {
    const que = nombreLegible(input.ultimoFallo.herramienta);
    const detalle = input.ultimoFallo.error.replace(/^error:\s*/i, "").trim();
    const porque = pareceTextoParaPersonas(detalle) ? ` (${detalle.replace(/\.$/, "")})` : "";
    return {
      texto:
        `Intenté ${que} dos veces y falló igual${porque}. No es algo que tengas que arreglar tú. ` +
        "Si quieres, lo dejo con una persona del equipo: dime «sí, con una persona» y abro el caso con su código.",
      ofrecerPersona: true,
    };
  }
  if (input.agotoRondas) {
    const ultimos = input.consultado.slice(-3).map((c) => nombreLegible(c.split(" → ")[0] ?? c));
    return {
      texto:
        "Hice varias revisiones seguidas y no alcancé a cerrar la respuesta" +
        (ultimos.length ? ` (lo último fue: ${ultimos.join(", ")})` : "") +
        ". ¿Sigo desde ahí? Si prefieres, también te comunico con una persona del equipo.",
      ofrecerPersona: false,
    };
  }
  return { texto: input.reply || RESPUESTA_VACIA, ofrecerPersona: false };
}
