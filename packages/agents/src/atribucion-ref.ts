import { randomBytes } from "node:crypto";

/**
 * L2 (19-dic-2026) — EL `ref` CORTO QUE UNE EL PAGO CON LA CONVERSACIÓN DEL BOT VENDEDOR.
 *
 * Sin esto la campaña se optimiza a «conversaciones», no a ventas: nadie sabe qué conversación (ni qué
 * anuncio) terminó en un pago. Cada conversación del bot vendedor tiene UN `ref` de 8 caracteres que
 * viaja en los enlaces a `/precios` y `/crear`; la web ya lo guarda en la cookie de atribución y lo
 * manda al checkout y al registro, y el pago lo resuelve contra `attribution_refs`.
 *
 * El `ref` lo pone el CÓDIGO, no el modelo: el bot escribe el enlace como siempre y, antes de mandarlo,
 * `enlacesConRef` le agrega el parámetro. Pedirle al modelo que llame una herramienta en cada enlace es
 * pedirle que se acuerde siempre, y la atribución que falta una de cada diez veces no sirve para medir.
 */

/** Sin 0/1/i/l/o: se lee y se dicta sin confusiones. 31 símbolos ^ 8 ≈ 8,5 × 10^11. */
export const ALFABETO_REF = "23456789abcdefghjkmnpqrstuvwxyz";
export const LARGO_REF = 8;
export const DIAS_DE_VIGENCIA_REF = 30;
const FORMA_REF = new RegExp(`^[${ALFABETO_REF}]{${LARGO_REF}}$`);

/** Un `ref` nuevo, uniforme sobre el alfabeto (descarta los bytes que sesgarían el módulo). */
export function nuevoRef(azar: (n: number) => Buffer = randomBytes): string {
  const tope = 256 - (256 % ALFABETO_REF.length);
  let out = "";
  while (out.length < LARGO_REF) {
    for (const b of azar(LARGO_REF * 2)) {
      if (b < tope) out += ALFABETO_REF[b % ALFABETO_REF.length];
      if (out.length === LARGO_REF) break;
    }
  }
  return out;
}

/** ¿Tiene la forma de un `ref`? (lo que llega del navegador no se cree: se valida antes de consultar). */
export function esRefValido(ref: unknown): ref is string {
  return typeof ref === "string" && FORMA_REF.test(ref);
}

/** Un `ref` sirve 30 días desde que se creó: después, el pago ya no se le atribuye a esa conversación. */
export function refVigente(creadoEn: Date, ahora: Date = new Date()): boolean {
  const edad = ahora.getTime() - creadoEn.getTime();
  return edad >= 0 && edad < DIAS_DE_VIGENCIA_REF * 24 * 3600_000;
}

/** Las páginas del embudo a las que el `ref` acompaña. */
const RUTAS_CON_REF = new Set(["/precios", "/crear"]);
const HOSTS_DE_CONVERSIA = new Set(["conversia.cl", "www.conversia.cl", "app.conversia.cl"]);
// Un enlace a conversia.cl dentro del texto: hasta el primer espacio, cierre de paréntesis o comilla.
const ENLACE = /https?:\/\/(?:www\.|app\.)?conversia\.cl\/[^\s)<>"'\]]*/gi;

/**
 * Agrega `ref` a cada enlace a `/precios` o `/crear` de Conversia en el texto, y deja todo lo demás
 * igual (los `utm_*`, el ancla, los demás enlaces). Si el enlace ya traía un `ref`, lo reemplaza: el
 * que manda es el de ESTA conversación. La puntuación final de la frase no se toma como parte del
 * enlace. PURA.
 */
export function enlacesConRef(texto: string, ref: string): { texto: string; cambiados: number } {
  if (!esRefValido(ref)) return { texto, cambiados: 0 };
  let cambiados = 0;
  const nuevo = texto.replace(ENLACE, (crudo) => {
    // «…/precios.» o «…/crear,»: el punto o la coma son de la frase.
    const m = /[.,;:!?¡¿]+$/.exec(crudo);
    const cola = m ? m[0] : "";
    const enlace = cola ? crudo.slice(0, -cola.length) : crudo;
    let url: URL;
    try {
      url = new URL(enlace);
    } catch {
      return crudo;
    }
    const ruta = url.pathname.replace(/\/+$/, "") || "/";
    if (!HOSTS_DE_CONVERSIA.has(url.hostname.toLowerCase()) || !RUTAS_CON_REF.has(ruta)) return crudo;
    url.searchParams.set("ref", ref);
    cambiados++;
    return url.toString() + cola;
  });
  return { texto: nuevo, cambiados };
}
