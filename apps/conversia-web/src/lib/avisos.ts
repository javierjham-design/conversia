/**
 * A5 — la campana de AVISOS del panel de Conversia, en piezas puras.
 *
 * El worker siempre guardó los avisos del panel (`in_app`) en la tabla `notifications`, pero
 * conversia-web no tenía ninguna pantalla que los leyera: «te quedan pocos créditos», «la IA pasó
 * un cliente a una persona», «una conversación lleva 20 minutos sin respuesta» o «el equipo
 * respondió tu caso» quedaban guardados y nadie los veía. Le llegaban al dueño solo si había
 * activado el push, que es un paso opcional.
 */

export type Aviso = {
  id: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  readAt: string | null;
  createdAt: string;
};

/** «hace 5 min», «hace 3 h», «hace 2 d». */
export function haceCuanto(iso: string, ahora: number = Date.now()): string {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "";
  const m = Math.floor((ahora - t) / 60000);
  if (m < 1) return "recién";
  if (m < 60) return `hace ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `hace ${h} h`;
  return `hace ${Math.floor(h / 24)} d`;
}

/** El número del globo: más de 9 no cabe y tampoco agrega nada. */
export function etiquetaDeNoLeidos(n: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 9 ? "9+" : String(n);
}

/**
 * A dónde lleva tocar el aviso. Solo rutas INTERNAS del panel: el enlace viene de la base, y un
 * `//otro-sitio` o un `javascript:` no pueden terminar en un `router.push`. El `org=` que agrega el
 * despachador se conserva (sirve para cambiar de cuenta a quien maneja varias).
 */
export function destinoDelAviso(link: string | null | undefined): string | null {
  const l = (link ?? "").trim();
  if (!l.startsWith("/") || l.startsWith("//") || /[\s\\]/.test(l)) return null;
  return l;
}

/** El texto accesible del botón de la campana. */
export function etiquetaDeLaCampana(noLeidos: number, pendientes: number): string {
  const partes: string[] = [];
  partes.push(noLeidos > 0 ? `${noLeidos} aviso${noLeidos === 1 ? "" : "s"} sin leer` : "Avisos");
  if (pendientes > 0) partes.push(`${pendientes} conversaci${pendientes === 1 ? "ón te espera" : "ones te esperan"}`);
  return partes.join(" · ");
}
