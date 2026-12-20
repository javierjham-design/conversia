/**
 * L3 — LA HUELLA DE ESTE NAVEGADOR PARA EL ANTIABUSO DE `/crear`.
 *
 * La API cuenta los borradores por navegador cuando lo reconoce y por IP solo cuando no: así una
 * oficina o una universidad con una sola IP pública no deja fuera al cuarto prospecto de la hora.
 * La huella la emite y firma la API (`GET /public/crear/huella`); acá se guarda en una cookie del
 * dominio de la web —una cookie de la API sería de terceros y Safari la descarta— y se manda en el
 * cuerpo del borrador.
 *
 * Nunca bloquea: sin cookies, sin red o con la API caída devuelve null y el borrador sigue, contado
 * por IP.
 */
export const COOKIE_HUELLA = "cv_huella";
const UN_ANIO_SEG = 365 * 24 * 3600;
const FORMA = /^[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}$/;

export interface DocumentoConCookies {
  cookie: string;
}

/** La huella guardada en la cookie, si tiene la forma correcta. PURA. */
export function leerHuellaGuardada(cookies: string): string | null {
  for (const parte of cookies.split(";")) {
    const [k, ...v] = parte.trim().split("=");
    if (k === COOKIE_HUELLA) {
      const valor = decodeURIComponent(v.join("="));
      return FORMA.test(valor) ? valor : null;
    }
  }
  return null;
}

/** La cookie que guarda la huella: un año, solo este sitio, `Secure` fuera de http local. PURA. */
export function cookieDeHuella(huella: string, https: boolean): string {
  return `${COOKIE_HUELLA}=${encodeURIComponent(huella)}; Max-Age=${UN_ANIO_SEG}; Path=/; SameSite=Lax${https ? "; Secure" : ""}`;
}

/** La huella de este navegador: la guardada o una nueva pedida a la API. Nunca lanza. */
export async function obtenerHuella(
  api: string,
  doc: DocumentoConCookies | undefined = typeof document !== "undefined" ? document : undefined,
  pedir: typeof fetch = fetch,
  https: boolean = typeof location !== "undefined" ? location.protocol === "https:" : true,
): Promise<string | null> {
  try {
    if (!doc) return null;
    const guardada = leerHuellaGuardada(doc.cookie);
    if (guardada) return guardada;
    const r = await pedir(`${api}/public/crear/huella`);
    if (!r.ok) return null;
    const { huella } = (await r.json()) as { huella?: unknown };
    if (typeof huella !== "string" || !FORMA.test(huella)) return null;
    doc.cookie = cookieDeHuella(huella, https);
    return huella;
  } catch {
    return null;
  }
}
