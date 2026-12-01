/**
 * ATRIBUCIÓN DEL ANUNCIO (M1) — de dónde vino esta persona.
 *
 * Sin esto, un registro es un registro y nada más: no se sabe de qué anuncio salió, así que no se
 * puede saber qué campaña funciona ni cuánto cuesta un cliente por rubro. Y es información que se
 * pierde para siempre en el primer clic — cuando la persona vuelve mañana, el `fbclid` ya no está
 * en la URL.
 *
 * Se guarda en una cookie PROPIA (`cv_attr`), no en `localStorage`, por una razón concreta: el
 * servidor la necesita leer en `/registro` para armar el `user_data` del evento, y
 * `localStorage` no viaja en la petición.
 *
 * ## Primer toque y último toque
 *
 * El PRIMER toque no se sobrescribe nunca: es el anuncio que trajo a la persona, y es lo que hay
 * que acreditar. El ÚLTIMO sí: sirve para ver qué la hizo volver. Guardar solo uno de los dos
 * obliga a elegir entre «quién lo trajo» y «quién lo cerró», que son preguntas distintas.
 */

/** La cookie de atribución. 90 días: el mismo horizonte que declara la política de privacidad. */
export const COOKIE_ATRIBUCION = "cv_attr";
export const DIAS_ATRIBUCION = 90;

/** Las claves de UTM que se guardan. Lista cerrada: lo que no esté acá no entra. */
export const CLAVES_UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

/** Un toque: de dónde vino y cuándo. */
export interface Toque {
  utm?: Partial<Record<(typeof CLAVES_UTM)[number], string>>;
  /** `fbc` con el formato que Meta espera: `fb.1.<ms>.<fbclid>`. */
  fbc?: string;
  /** Cookie `_fbp`, que pone el propio Pixel. */
  fbp?: string;
  /** `ref` del bot vendedor. */
  ref?: string;
  /** Página de entrada (solo la ruta: la query puede traer datos). */
  entrada?: string;
  /** Referente, solo el origen. */
  referrer?: string;
  /** Hora, en ISO. */
  at?: string;
}

export interface Atribucion {
  primero?: Toque;
  ultimo?: Toque;
}

const MAX_LARGO = 300;
const recortar = (v: string) => v.slice(0, MAX_LARGO);

/**
 * `fbclid` → `fbc`, con el formato que Meta exige: `fb.1.<timestamp ms>.<fbclid>`.
 *
 * El `1` es el «subdomain index» y va fijo en 1 para un dominio como `conversia.cl`. Con el
 * formato mal armado Meta descarta el identificador en silencio: el evento llega, la calidad de
 * coincidencia baja, y no hay ningún error que lo explique.
 */
export function fbcDesdeFbclid(fbclid: string, ahoraMs: number = Date.now()): string {
  return `fb.1.${ahoraMs}.${fbclid}`;
}

/** Lee el toque actual de la URL y del documento. PURA respecto del navegador: recibe todo. */
export function toqueDesdeEntrada(input: {
  search: string;
  pathname: string;
  referrer: string;
  fbp?: string | null;
  ahoraMs?: number;
}): Toque {
  const q = new URLSearchParams(input.search);
  const utm: Record<string, string> = {};
  for (const k of CLAVES_UTM) {
    const v = q.get(k);
    if (v) utm[k] = recortar(v);
  }
  const fbclid = q.get("fbclid");
  const ref = q.get("ref");
  // Del referente solo el ORIGEN: la ruta de donde venía puede ser información de esa persona.
  let referrer = "";
  try {
    referrer = input.referrer ? new URL(input.referrer).origin : "";
  } catch {
    referrer = "";
  }
  return {
    ...(Object.keys(utm).length ? { utm: utm as Toque["utm"] } : {}),
    ...(fbclid ? { fbc: fbcDesdeFbclid(recortar(fbclid), input.ahoraMs ?? Date.now()) } : {}),
    ...(input.fbp ? { fbp: recortar(input.fbp) } : {}),
    ...(ref ? { ref: recortar(ref) } : {}),
    entrada: input.pathname,
    ...(referrer ? { referrer } : {}),
    at: new Date(input.ahoraMs ?? Date.now()).toISOString(),
  };
}

/**
 * Mezcla el toque nuevo con lo que ya había. PURA.
 *
 * El primero se conserva; el último se reemplaza. Y un toque SIN señal de anuncio (nadie llegó de
 * una campaña, solo escribió la dirección) no sobrescribe un último toque que sí la tenía: si lo
 * hiciera, bastaría con que la persona recargara la página para borrar de dónde vino.
 */
export function mezclarAtribucion(previa: Atribucion | null, nuevo: Toque): Atribucion {
  const tieneSenal = Boolean(nuevo.fbc || nuevo.ref || (nuevo.utm && Object.keys(nuevo.utm).length));
  if (!previa?.primero) return { primero: nuevo, ultimo: nuevo };
  if (!tieneSenal) {
    // Se refresca el `fbp` igual (lo acaba de poner el Pixel y mejora la coincidencia), pero no
    // se toca de dónde vino.
    const ultimo = previa.ultimo ? { ...previa.ultimo, ...(nuevo.fbp ? { fbp: nuevo.fbp } : {}) } : nuevo;
    return { primero: previa.primero, ultimo };
  }
  return { primero: previa.primero, ultimo: nuevo };
}

/** Serializa para la cookie. Acotado: una cookie gigante se descarta entera. */
export function serializarAtribucion(a: Atribucion): string {
  return encodeURIComponent(JSON.stringify(a)).slice(0, 3500);
}

export function parsearAtribucion(valor: string | null | undefined): Atribucion | null {
  if (!valor) return null;
  try {
    const o = JSON.parse(decodeURIComponent(valor));
    return o && typeof o === "object" ? (o as Atribucion) : null;
  } catch {
    return null;
  }
}

/** Lo que se le manda al API: plano y con lo que de verdad sirve para el evento. */
export function atribucionParaElApi(a: Atribucion | null): Record<string, unknown> | undefined {
  if (!a?.primero) return undefined;
  const u = a.ultimo ?? a.primero;
  return {
    firstTouch: a.primero,
    lastTouch: u,
    // `fbc` y `fbp` se suben al primer nivel porque son los que van al `user_data` del evento:
    // el servidor no tiene por qué saber la forma interna de los toques para armarlo.
    ...(u.fbc || a.primero.fbc ? { fbc: u.fbc ?? a.primero.fbc } : {}),
    ...(u.fbp || a.primero.fbp ? { fbp: u.fbp ?? a.primero.fbp } : {}),
    ...(a.primero.ref || u.ref ? { ref: a.primero.ref ?? u.ref } : {}),
  };
}
