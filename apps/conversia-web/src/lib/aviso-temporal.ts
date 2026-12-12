/**
 * UN AVISO DE ÉXITO QUE SE ALCANZA A LEER (recorrido QA, 12-dic-2026).
 *
 * En Inicio, tras «Cambiarme», el banner ponía el mensaje de éxito y en la MISMA pasada se
 * ocultaba (`setSt(null)` → el componente devolvía `null`): el éxito nunca se veía y el cliente no
 * sabía si el cambio había funcionado. El aviso se muestra y se retira solo después de `ms`.
 * Devuelve la función que cancela el retiro (para el desmontaje).
 */
export const DURACION_AVISO_MS = 3000;

export function mostrarAvisoTemporal(
  poner: (texto: string | null) => void,
  texto: string,
  ms: number = DURACION_AVISO_MS,
  programar: (fn: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
): () => void {
  poner(texto);
  const t = programar(() => poner(null), ms);
  return () => clearTimeout(t);
}
