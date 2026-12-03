/**
 * EL LINK DE PAGO QUE VE EL CLIENTE ES EL QUE GENERÓ LA PASARELA, LETRA POR LETRA.
 *
 * Prueba funcional del 3-dic-2026, con IA real: el bot generó un link de Flow por $35.000 y, al
 * escribirlo en su respuesta, el modelo lo copió con UNA letra cambiada en el token
 * ("…bHNq…" donde Flow había dado "…bDNq…"). El cliente abría un link roto, o peor, uno que
 * no correspondía a su cobro, y el pago nunca se registraba. Un modelo de lenguaje no copia
 * fielmente una cadena aleatoria de cien caracteres; eso no se arregla con una instrucción.
 *
 * Por eso el link no se le confía al modelo: después del turno, cualquier link de pasarela que
 * aparezca en la respuesta se REEMPLAZA por el exacto que devolvió la herramienta, y si el
 * modelo no lo puso, se agrega al final.
 */

/** Links de las pasarelas que usa `enviarLinkDePago` (Flow y Getnet, producción y pruebas). */
const LINK_DE_PASARELA = /https?:\/\/(?:www\.|sandbox\.)?flow\.cl\/[^\s)\]>"']*|https?:\/\/checkout(?:\.test)?\.getnet\.cl\/[^\s)\]>"']*/gi;

/** Los links que la herramienta de cobro devolvió en este turno (sin repetir, en orden). */
export function linksDePagoDelTurno(eventos: ReadonlyArray<{ name: string; output?: unknown; isError?: boolean }> | undefined): string[] {
  const out: string[] = [];
  for (const e of eventos ?? []) {
    if (e.name !== "enviarLinkDePago" || e.isError) continue;
    let salida: unknown = e.output;
    if (typeof salida === "string") {
      try {
        salida = JSON.parse(salida);
      } catch {
        continue;
      }
    }
    const url = (salida as { ok?: unknown; url?: unknown } | null)?.ok === true ? (salida as { url?: unknown }).url : null;
    if (typeof url === "string" && /^https?:\/\//.test(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

/**
 * La respuesta con los links de pago EXACTOS. Si el modelo escribió links de pasarela, se
 * reemplazan en orden por los reales (el último real cubre a los que sobren); si no escribió
 * ninguno, el real se agrega al final. Sin links reales en el turno, la respuesta no se toca.
 */
export function conLinksDePagoExactos(respuesta: string, reales: string[]): string {
  if (!reales.length) return respuesta;
  let i = 0;
  let huboLink = false;
  const corregida = respuesta.replace(LINK_DE_PASARELA, () => {
    huboLink = true;
    const real = reales[Math.min(i, reales.length - 1)]!;
    i++;
    return real;
  });
  if (huboLink) return corregida;
  return `${respuesta.trimEnd()}\n\nLink de pago: ${reales[reales.length - 1]}`;
}
