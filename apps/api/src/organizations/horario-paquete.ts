/**
 * TRADUCTOR DEL HORARIO QUE TRAE EL PAQUETE DEL RUBRO.
 *
 * El defecto que viene a cerrar (encontrado el 30-nov-2026 corriendo F4 con IA real). Las 26
 * plantillas de rubro traen el horario en forma PLANA:
 *
 *   "businessHours": { "mon": ["10:00-20:00"], …, "sun": [] }
 *
 * y `vertical.service.ts` lo copiaba tal cual a `settings.businessHours`. Pero **todo** el
 * producto lee `settings.businessHours.hours` con tramos `[{from,to}]`:
 * `businessHoursSchema` (business-data.ts), `GET /settings/hours`, el checklist de
 * implantación (`hasAnyInterval(businessHours.hours)`), las horas tranquilas de los
 * recordatorios de cita (`input.businessHours?.hours`) y el simulador de flujos. O sea que la
 * forma plana **no la leía nadie**.
 *
 * Qué veía el cliente nuevo, comprobado desde fuera con un registro real: la plantilla decía
 * instalar 10-20, y `GET /settings/hours` devolvía `{"hours":{}}`. En el panel, horario vacío;
 * en el checklist, «te falta el horario» para siempre; y los recordatorios cayendo a las horas
 * tranquilas por defecto en vez de a las del negocio. Pasaba en los 26 rubros.
 *
 * Esto traduce. Acepta también la forma canónica, para que una plantilla futura pueda traerla
 * ya buena sin que haya que tocar nada aquí.
 */

export type Tramo = { from: string; to: string };

const DIAS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/**
 * Hora de RELOJ, no solo «dos dígitos, dos puntos, dos dígitos». `businessHoursSchema` se
 * conforma con `\d{2}:\d{2}`, así que un `25:99` le pasaría; aquí no, porque lo que entra por
 * esta puerta son datos de una plantilla que nadie revisa a mano y acabaría en la agenda.
 */
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const RANGO = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/;
/** `businessHoursSchema` admite 4 tramos por día como máximo. */
const MAX_TRAMOS = 4;

const esHora = (v: unknown) => typeof v === "string" && HHMM.test(v);

/**
 * Devuelve el `hours` canónico, o `null` si no hay NI UN tramo utilizable.
 *
 * Un día presente pero vacío (`"sun": []`) se conserva como `[]` a propósito: dice «cerrado»,
 * que es información del rubro, y así el panel lo muestra cerrado en vez de en blanco. Pero si
 * TODOS los días quedaran vacíos devuelve `null`: escribir un horario sin una sola hora haría
 * que el checklist diera por hecho un paso que el dueño no ha dado.
 */
export function horarioDelPaquete(crudo: unknown): Record<string, Tramo[]> | null {
  if (!crudo || typeof crudo !== "object") return null;
  const obj = crudo as Record<string, unknown>;
  const salida: Record<string, Tramo[]> = {};

  // Ya canónico: `{ hours: { mon: [{from,to}] } }`. Se filtra igual, que una plantilla mal
  // escrita no pase sin más por venir con la forma buena.
  const fuente = (obj.hours && typeof obj.hours === "object" ? obj.hours : obj) as Record<string, unknown>;
  const yaCanonico = fuente !== obj;

  for (const dia of DIAS) {
    const valor = fuente[dia];
    if (!Array.isArray(valor)) continue;
    const tramos: Tramo[] = [];
    for (const item of valor) {
      if (yaCanonico || (item && typeof item === "object")) {
        const t = item as { from?: unknown; to?: unknown };
        if (esHora(t?.from) && esHora(t?.to)) tramos.push({ from: t.from as string, to: t.to as string });
        continue;
      }
      const m = RANGO.exec(String(item).trim());
      if (m && esHora(m[1]) && esHora(m[2])) tramos.push({ from: m[1], to: m[2] });
    }
    salida[dia] = tramos.slice(0, MAX_TRAMOS);
  }

  if (Object.keys(salida).length === 0) return null;
  const hayAlgunaHora = Object.values(salida).some((t) => t.length > 0);
  return hayAlgunaHora ? salida : null;
}

/**
 * Qué escribir en `settings.businessHours` al instalar un paquete, dado lo que ya había.
 *
 * Devuelve `null` cuando NO hay que tocar nada. Dos razones para no tocar: que el paquete no
 * traiga horario utilizable, o que **el dueño ya tenga el suyo** — instalar o reinstalar un
 * rubro no puede borrarle las horas que configuró a mano.
 *
 * Los `holidays` que ya hubiera se conservan. Las claves planas de una instalación vieja NO se
 * arrastran: no las lee nadie y solo confunden al mirar el JSON.
 */
export function businessHoursTrasInstalar(previo: unknown, delPaquete: unknown): { hours: Record<string, Tramo[]>; holidays?: string[] } | null {
  const antes = (previo && typeof previo === "object" ? previo : {}) as Record<string, unknown>;
  const suyas = antes.hours;
  const duenoYaTieneHorario = !!suyas && typeof suyas === "object" && Object.values(suyas as Record<string, unknown>).some((v) => Array.isArray(v) && v.length > 0);
  if (duenoYaTieneHorario) return null;

  const hours = horarioDelPaquete(delPaquete);
  if (!hours) return null;

  const holidays = Array.isArray(antes.holidays) ? (antes.holidays as string[]) : undefined;
  return holidays ? { hours, holidays } : { hours };
}
