/**
 * MONTOS: lo que se puede cobrar y lo que alguien dijo.
 *
 * Dos defectos de la prueba funcional del 3-dic-2026 con IA real, los dos de plata:
 *  - El bot de un servicio a domicilio mandó un LINK DE PAGO por $50.000 por "limpieza profunda",
 *    un servicio que el negocio no tiene (su catálogo: "Instalación" y "Visita de diagnóstico
 *    $20.000"). El cliente lo pagó. `enviarLinkDePago` aceptaba cualquier monto.
 *  - Convi le creó a una barbería "Corte de cabello $12.000" con un precio que el dueño nunca dijo.
 *
 * Las dos reglas viven en el SERVIDOR: el modelo que inventa un monto es el mismo que leería la
 * instrucción de no inventarlo.
 */

/**
 * Los montos escritos en un texto, como los escribe un chileno: "12000", "12.000", "$12.000",
 * "12 mil", "12k", "12 lucas". Se usa para saber si un número lo dijo alguien, no para leer
 * precios de una página.
 */
export function montosEnTexto(texto: string): Set<number> {
  const t = (texto ?? "").toLowerCase();
  const out = new Set<number>();
  // "12 mil", "12k", "12 lucas" / "12 luca", también con decimales ("12,5 mil").
  for (const m of t.matchAll(/(\d+(?:[.,]\d+)?)\s*(mil|k|lucas?)\b/g)) {
    const n = Number(m[1].replace(",", "."));
    if (Number.isFinite(n)) out.add(Math.round(n * 1000));
  }
  // "12.000", "12,000", "1.250.000", "$12.000"
  for (const m of t.matchAll(/\d{1,3}(?:[.,]\d{3})+/g)) out.add(Number(m[0].replace(/[.,]/g, "")));
  // "12000"
  for (const m of t.matchAll(/\d+/g)) out.add(Number(m[0]));
  return out;
}

/**
 * ¿Se puede mandar un link de pago por este monto?
 *
 * Sí, si es el precio de un servicio cargado, la suma de dos (un combo dicho en voz alta), o un
 * monto que el dueño escribió en sus instrucciones de cobro ("cobra un abono de $10.000"). Un
 * negocio que vende con CATÁLOGO (productos con cantidades, despacho) arma totales que no se
 * pueden adivinar: ahí no se restringe.
 */
export function montoCobrable(monto: number, d: { precios: number[]; instrucciones?: string | null; conCatalogo?: boolean }): boolean {
  if (!Number.isFinite(monto) || monto <= 0) return false;
  if (d.conCatalogo) return true;
  const m = Math.round(monto);
  const precios = d.precios.filter((p) => Number.isFinite(p) && p > 0).map((p) => Math.round(p));
  const validos = new Set<number>(precios);
  for (const a of precios) for (const b of precios) validos.add(a + b);
  for (const n of montosEnTexto(d.instrucciones ?? "")) validos.add(n);
  return validos.has(m);
}
