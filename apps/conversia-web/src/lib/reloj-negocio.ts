/**
 * LA HORA DEL NEGOCIO, no la del servidor ni la del aparato.
 *
 * «Hoy» mostraba «04:08 a. m.» a la 01:50 de Chile: la pantalla se dibujaba en el servidor (en
 * UTC) y `suppressHydrationWarning` escondía justo la diferencia que había que ver. Ahora la
 * hora solo se calcula EN EL NAVEGADOR (después de montar) y siempre en la zona del negocio,
 * con Santiago como respaldo — nunca la zona de la máquina, que en el CI es UTC y en un
 * notebook de viaje es cualquiera.
 *
 * Funciones puras: reciben el instante, así se prueban con relojes fijos.
 */

export const ZONA_POR_DEFECTO = "America/Santiago";

/** La zona pedida si el navegador la conoce; si no, Santiago. */
function zonaValida(tz?: string | null): string {
  if (!tz) return ZONA_POR_DEFECTO;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    return ZONA_POR_DEFECTO;
  }
}

/** Hora (0-23) en la zona del negocio. */
export function horaEn(ahora: Date, tz?: string | null): number {
  const h = Number(new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: zonaValida(tz) }).format(ahora));
  return h === 24 ? 0 : h;
}

/** Canon §6: «Buenos días» <12 · «Buenas tardes» 12–19:59 · «Buenas noches» ≥20. */
export function saludoPorHora(ahora: Date, tz?: string | null): string {
  const h = horaEn(ahora, tz);
  if (h < 12) return "Buenos días";
  if (h < 20) return "Buenas tardes";
  return "Buenas noches";
}

/** «Jueves, 3 de diciembre» y «01:50», en la zona del negocio. */
export function partesDeAhora(ahora: Date, tz?: string | null): { fecha: string; hora: string } {
  const timeZone = zonaValida(tz);
  const fecha = new Intl.DateTimeFormat("es-CL", { weekday: "long", day: "numeric", month: "long", timeZone }).format(ahora);
  const hora = new Intl.DateTimeFormat("es-CL", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(ahora);
  return { fecha: fecha.charAt(0).toLocaleUpperCase("es-CL") + fecha.slice(1), hora };
}

/**
 * «Jueves, 3 de diciembre» y no «Jueves, 03 De Diciembre». La Agenda ponía mayúscula a CADA
 * palabra con `text-transform: capitalize`; en castellano va solo la primera.
 */
export function conMayusculaInicial(texto: string): string {
  return texto ? texto.charAt(0).toLocaleUpperCase("es-CL") + texto.slice(1) : texto;
}
