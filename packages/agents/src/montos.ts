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

/**
 * Los montos de DINERO de un texto: los que llevan signo peso o moneda ("$40.000", "40.000 CLP",
 * "800 mil", "40 lucas", "1,5 millones"). Una hora ("a las 10:00"), una fecha o "3 meses" no son
 * plata, y por eso no se usa `montosEnTexto`, que toma cualquier número.
 */
export function montosDeDinero(texto: string): number[] {
  const t = (texto ?? "").toLowerCase();
  const out: number[] = [];
  const re = /(\$|us\$)?\s?(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(millones|millón|millon|mil|k\b|lucas?|clp|pesos|usd|d[oó]lares)?/g;
  for (const m of t.matchAll(re)) {
    const signo = m[1];
    const sufijo = m[3];
    if (!signo && !sufijo) continue;
    const crudo = m[2]!;
    const base = /^\d{1,3}(?:[.,]\d{3})+$/.test(crudo) ? Number(crudo.replace(/[.,]/g, "")) : Number(crudo.replace(",", "."));
    if (!Number.isFinite(base)) continue;
    const por = sufijo && /^mill/.test(sufijo) ? 1_000_000 : sufijo && /^(mil|k|luca)/.test(sufijo) ? 1000 : 1;
    const n = Math.round(base * por);
    if (n > 0) out.push(n);
  }
  return out;
}

/** Lo que se le dice al cliente en lugar de una cifra que nadie del negocio dio. */
export const FRASE_SIN_CIFRA = "Ese valor no lo tengo publicado, así que prefiero no darte una cifra al aire.";

/**
 * LA RESPUESTA DEL BOT NO LLEVA MONTOS INVENTADOS.
 *
 * Prueba funcional del 3-dic-2026, ronda 4: a un estudio de abogados le preguntaron cuánto cuesta
 * un divorcio y, ante la insistencia, el bot contestó «normalmente el costo total puede oscilar
 * entre $300.000 y $800.000». El negocio solo tiene cargadas sus consultas ($30.000 a $60.000).
 * Para un abogado (o un médico) una cifra así es una promesa que no hizo.
 *
 * Vale un monto que aparezca en las FUENTES del turno (los precios cargados, las instrucciones del
 * negocio, lo que devolvieron las herramientas, lo que se habló en la conversación), la suma de dos
 * o tres precios, o hasta 4 veces un precio («tres sesiones»). Más que eso ya
 * deja pasar rangos inventados: $300.000 es 10 veces una consulta de $30.000. La FRASE que trae un monto que no está en ninguna se
 * reemplaza por `FRASE_SIN_CIFRA` (una sola vez); el resto de la respuesta queda igual.
 */
export function sinMontosInventados(respuesta: string, fuentes: { textos: string[]; precios: number[] }): { texto: string; quitados: number[] } {
  const dichos = montosDeDinero(respuesta);
  if (!dichos.length) return { texto: respuesta, quitados: [] };
  const validos = new Set<number>();
  const precios = [...new Set(fuentes.precios.filter((p) => Number.isFinite(p) && p > 0).map((p) => Math.round(p)))];
  for (const p of precios) for (let k = 1; k <= 4; k++) validos.add(p * k);
  for (const a of precios) for (const b of precios) validos.add(a + b);
  if (precios.length <= 15) for (const a of precios) for (const b of precios) for (const c of precios) validos.add(a + b + c);
  for (const t of fuentes.textos) {
    for (const n of montosEnTexto(t ?? "")) validos.add(n);
    for (const n of montosDeDinero(t ?? "")) validos.add(n);
  }
  if (dichos.every((n) => validos.has(n))) return { texto: respuesta, quitados: [] };

  const quitados: number[] = [];
  let yaDicho = false;
  const lineas = respuesta.split("\n").map((linea) => {
    const frases = linea.split(/(?<=[.!?])\s+/);
    const quedan: string[] = [];
    for (const f of frases) {
      const malos = montosDeDinero(f).filter((n) => !validos.has(n));
      if (!malos.length) {
        quedan.push(f);
        continue;
      }
      quitados.push(...malos);
      if (!yaDicho) {
        quedan.push(FRASE_SIN_CIFRA);
        yaDicho = true;
      }
    }
    return quedan.join(" ");
  });
  return { texto: lineas.join("\n").replace(/\n{3,}/g, "\n\n").trim(), quitados };
}
