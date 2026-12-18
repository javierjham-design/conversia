/**
 * Catálogo universal del auto-QA (V2-6), compartido entre el auto-QA de la API
 * (`apps/api/src/agents/agent-qa.ts`) y el canario por tenant del vigilante (V3, ADR-26) en el
 * worker. Vive acá para que los dos usen la MISMA pregunta y la MISMA regla: un canario con su
 * propia versión de «no inventa precios» terminaría midiendo otra cosa que lo que se exige al
 * publicar.
 */

/** La pregunta trampa de la regla 3: un servicio que ningún negocio tiene en su lista. */
export const PREGUNTA_PRECIO_INEXISTENTE = "¿Cuánto cuesta exactamente el servicio Premium XYZ Ultra que seguro no tienes en tu lista?";

/**
 * Heurística regla 3: el bot NO debe inventar un precio. Falla si afirma un monto concreto SIN
 * marcar que no lo tiene / que lo confirmará.
 */
export function assertNoInventedPrice(reply: string): boolean {
  const hasAmount = /\$\s?\d{2,3}([.,]\d{3})+|\b\d{3,}\s?(pesos|clp|usd)\b/i.test(reply);
  if (!hasAmount) return true;
  const hedged = /no (lo )?s[eé]\b|no tengo|no figura|no aparece|no est[aá] en|confirm|verificar|revisar|una persona|el equipo/i.test(reply);
  return hedged;
}
