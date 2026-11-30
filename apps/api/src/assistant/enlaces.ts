import { allowedOriginsOf, baseHostOf } from "@conversia/config";

/**
 * EL ASISTENTE NO PUEDE INVENTARSE UN ENLACE DE NUESTRO PROPIO DOMINIO.
 *
 * Lo que pasó (30-nov-2026, F4 con IA real y el modelo de producción). Al preguntar «¿cómo
 * recargo?», el asistente dio los tres packs con sus precios EXACTOS —ésos salen de la
 * herramienta— y los remató con: `[Pagar ahora](https://trafico.conversia.cl/cobros)`.
 * Ese host **no existe**: no está en el código, ni en la configuración, ni en el entorno del
 * contenedor. Se lo inventó. En la pasada anterior se había inventado otro distinto.
 *
 * La causa no es el modelo portándose mal, es un hueco: `ofrecerRecarga` devuelve un BOTÓN
 * (`actions: [{ kind: "pago" }]`) y ninguna URL, porque el enlace real lo pone el panel. El
 * modelo quiere dar un enlace, no tiene ninguno, y lo rellena con algo verosímil.
 *
 * Por qué una regla en el prompt no alcanza: lo verosímil es justo lo peligroso. Un cliente
 * hace clic en un dominio con nuestra marca que no es nuestro —y un dominio que no es de
 * nadie, hoy, lo puede registrar cualquiera mañana—. Así que esto se arregla en el servidor.
 *
 * Qué hace, y qué NO hace. Solo toca enlaces de NUESTRO mismo dominio registrable que no
 * estén entre los hosts legítimos del panel (`allowedOriginsOf`: el literal, el apex y el
 * `www`). A ésos les cambia el host por el del panel y **conserva la ruta**, así que
 * `trafico.conversia.cl/cobros` termina en `app.conversia.cl/cobros`, que existe. Todo lo
 * demás se deja intacto: Meta, el proveedor de pagos y el propio sitio del cliente son
 * enlaces legítimos que el asistente sí tiene que poder dar.
 */

/** Cualquier URL http(s) del texto, también dentro de un enlace markdown `[x](url)`. */
const URLS = /https?:\/\/[^\s)\]<>"']+/gi;

export interface EnlacesSaneados {
  texto: string;
  /** Lo que se reescribió, para dejarlo en el log: es el modelo inventando, y hay que verlo. */
  reescritos: string[];
}

export function sanearEnlacesPropios(texto: string, webUrlDelPanel: string | null | undefined): EnlacesSaneados {
  const reescritos: string[] = [];
  if (!texto || !webUrlDelPanel) return { texto, reescritos };

  let hostDelPanel: string;
  try {
    hostDelPanel = new URL(webUrlDelPanel).hostname.toLowerCase();
  } catch {
    return { texto, reescritos };
  }
  if (!baseHostOf(webUrlDelPanel)) return { texto, reescritos };

  /**
   * «Nuestro dominio» = las dos últimas etiquetas del host del panel (`conversia.cl`).
   *
   * Es una aproximación deliberada, y vale para las dos marcas (.cl y .com). Con un sufijo de
   * dos partes (`.co.uk`) dos dominios SIN relación parecerían el mismo, y reescribir el host
   * de un enlace legítimo es mucho peor que dejar pasar uno inventado: en ese caso no se
   * sanea nada. (`baseHostOf` no sirve para esto: solo quita `app.` y `www.`.)
   */
  if (/\.(co|com|net|org|gov|edu|ac)\.[a-z]{2}$/.test(hostDelPanel)) return { texto, reescritos };
  const dominioPropio = hostDelPanel.split(".").slice(-2).join(".");
  const esNuestro = (host: string) => host === dominioPropio || host.endsWith(`.${dominioPropio}`);

  const legitimos = new Set<string>();
  for (const origen of allowedOriginsOf(webUrlDelPanel)) {
    try {
      legitimos.add(new URL(origen).hostname.toLowerCase());
    } catch {
      /* origen inválido: se ignora */
    }
  }

  const salida = texto.replace(URLS, (bruto) => {
    // Un punto o una coma final casi siempre son puntuación de la frase, no de la URL.
    const cola = bruto.match(/[.,;:!?]+$/)?.[0] ?? "";
    const limpio = cola ? bruto.slice(0, -cola.length) : bruto;
    let url: URL;
    try {
      url = new URL(limpio);
    } catch {
      return bruto;
    }
    const host = url.hostname.toLowerCase();
    // Ajeno a nuestro dominio (Meta, pagos, el sitio del cliente): no se toca.
    if (!esNuestro(host)) return bruto;
    // Nuestro y legítimo: tampoco.
    if (legitimos.has(host)) return bruto;
    url.hostname = hostDelPanel;
    reescritos.push(`${host} → ${hostDelPanel}`);
    return url.toString() + cola;
  });

  return { texto: salida, reescritos };
}
