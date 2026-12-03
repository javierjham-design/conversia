/**
 * QUÉ PLANES SE LE OFRECEN AL DUEÑO EN COBROS, Y CUÁNDO ESTÁ EN PRUEBA.
 *
 * El defecto (3-dic-2026): en la prueba gratis la pantalla decía «Al terminar tu período, el
 * 01-02-2027, volvemos a cobrar tu Prueba…» (un plan de $0 que no se cobra) y ofrecía cinco
 * botones «Pasarme al … el próximo período», dos de ellos planes RETIRADOS («Funcionando»,
 * «Gestionado»). La API ya los marca: `isPublic` es el catálogo vigente, `highlight` el plan
 * destacado. La pantalla los ignoraba. Todo puro, para probarlo con tablas.
 */

export type PlanDeCatalogo = { code: string; custom: boolean; isPublic?: boolean; highlight?: boolean };
export type MeDeCobros = {
  plan?: { code: string } | null;
  subscription?: { status?: string | null } | null;
  billing?: { trial?: { state?: string | null; endsAt?: string | null; daysLeft?: number | null } | null } | null;
} | null;

/**
 * La frase de la prueba, en lugar de la de «renovación»: cuándo termina y qué hacer. La fecha
 * en la hora de Chile (no la de la máquina).
 */
export function textoDePrueba(me: MeDeCobros, ahora: Date = new Date()): string {
  const t = me?.billing?.trial;
  const llamado = "Elige un plan para que tu asistente siga contestando sin cortes.";
  if (!t?.endsAt) return `Estás en tu prueba gratis. ${llamado}`;
  const fin = new Date(t.endsAt);
  const dias = typeof t.daysLeft === "number" ? t.daysLeft : Math.max(0, Math.ceil((fin.getTime() - ahora.getTime()) / 86_400_000));
  if (dias <= 0 || (t.state && t.state !== "active")) {
    return "Tu prueba gratis terminó. Elige un plan para que tu asistente vuelva a contestar.";
  }
  const fecha = new Intl.DateTimeFormat("es-CL", { day: "numeric", month: "long", timeZone: "America/Santiago" }).format(fin);
  return `Estás en tu prueba gratis: termina el ${fecha} (${dias === 1 ? "queda 1 día" : `quedan ${dias} días`}). ${llamado}`;
}

/**
 * Los planes que se muestran: el catálogo público vigente. El plan que el cliente YA tiene se
 * muestra aunque esté retirado (es lo que paga y tiene que poder verlo), pero no se le ofrece a
 * nadie más.
 */
export function planesQueSeMuestran<T extends PlanDeCatalogo>(planes: T[], planActual: string | null | undefined): T[] {
  return planes.filter((p) => p.isPublic !== false || p.code === planActual);
}

/** A cuáles se puede pasar el próximo período: públicos, con precio de lista, distintos del actual y del ya pedido. */
export function planesParaCambiar<T extends PlanDeCatalogo>(
  planes: T[],
  planActual: string | null | undefined,
  proximo: string | null | undefined,
): T[] {
  return planes.filter((p) => p.isPublic !== false && !p.custom && p.code !== planActual && p.code !== proximo);
}

/**
 * ¿Está en la prueba gratis? La suscripción en `TRIALING`, la prueba activa, o un plan que no
 * está en el catálogo contratable (el de prueba, costo 0, que la API no lista a propósito).
 * Con el catálogo todavía sin cargar no se decide por la tercera vía.
 */
export function estaEnPrueba(me: MeDeCobros, planes: PlanDeCatalogo[]): boolean {
  if (!me) return false;
  if ((me.subscription?.status ?? "").toLowerCase() === "trialing") return true;
  if (me.billing?.trial?.state === "active") return true;
  if (planes.length > 0 && me.plan && !planes.some((p) => p.code === me.plan!.code)) return true;
  return false;
}
