/**
 * FECHA Y HORA DE UNA CITA, LAS DOS EN LA MISMA ZONA (recorrido QA, 12-dic-2026).
 *
 * El formulario de reagendar tomaba la FECHA del ISO en UTC (`startsAt.slice(0, 10)`) y la HORA
 * en la zona del navegador. En Chile (UTC-3), una cita de las 21:00 o más tarde ya es «mañana» en
 * UTC: el formulario abría con el día siguiente, y guardar sin tocar nada MOVÍA la cita un día.
 *
 * La grilla de la agenda dibuja todo en la zona del navegador, así que esa es la zona por
 * omisión de los dos helpers; se puede pasar otra (los tests fijan America/Santiago).
 */
export function zonaDelNavegador(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function partes(ms: number, timeZone: string): Record<string, number> {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(f.formatToParts(new Date(ms)).filter((p) => p.type !== "literal").map((p) => [p.type, Number(p.value)]));
}

const dos = (n: number) => String(n).padStart(2, "0");

/** `{ date: "AAAA-MM-DD", time: "HH:MM" }` de un instante, en la zona dada. */
export function partesLocales(iso: string, timeZone: string = zonaDelNavegador()): { date: string; time: string } {
  const p = partes(new Date(iso).getTime(), timeZone);
  return { date: `${p.year}-${dos(p.month)}-${dos(p.day)}`, time: `${dos(p.hour)}:${dos(p.minute)}` };
}

/** Milisegundos que la zona va por delante de UTC en ese instante (Chile en diciembre: −3 h). */
function desfase(ms: number, timeZone: string): number {
  const p = partes(ms, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * El instante de una fecha y hora «de reloj» en la zona dada: la inversa de `partesLocales`.
 * Dos pasadas, para que el día del cambio de horario use el desfase de ESA hora y no el de la
 * medianoche.
 */
export function instanteDesdePartes(date: string, time: string, timeZone: string = zonaDelNavegador()): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const comoUTC = Date.UTC(y, m - 1, d, hh, mm);
  const primera = comoUTC - desfase(comoUTC, timeZone);
  return new Date(comoUTC - desfase(primera, timeZone));
}
