import { COOKIE_ATRIBUCION, atribucionParaElApi, parsearAtribucion } from "./atribucion";
import { leerCookie } from "./consentimiento";
import { medir, nuevoEventId, pixelListo, type EventoDelNavegador } from "./pixel";

/**
 * M1 — UN HITO MEDIDO POR LOS DOS LADOS, en una sola llamada.
 *
 * Cada hito del embudo (`Lead` en `/crear`, `CompleteRegistration` en `/registro`,
 * `InitiateCheckout` al irse a pagar) se manda desde el navegador **y** desde el servidor, a
 * propósito: el del navegador se pierde con cualquier bloqueador o si la persona cierra la
 * pestaña, y el del servidor no tiene `_fbp` ni el user agent real.
 *
 * Para que Meta los cuente como UNO y no como dos, los dos tienen que llevar el mismo
 * `event_id`. Lo genera el navegador —es el único que está en los dos lados de la misma
 * acción— y viaja en el cuerpo de la petición. Sin eso, cada conversión se cuenta doble y el
 * costo por adquisición que se ve en el panel es la mitad del real: el número con el que se
 * decide cuánto invertir, equivocado por un factor de dos.
 *
 * Devuelve justo lo que hay que mezclar en el cuerpo de la petición. Si no hay consentimiento,
 * el evento del navegador no sale y no hay cookie de atribución, pero el `eventId` se genera
 * igual: el evento del servidor existe de todas formas (la API de conversiones corre en el
 * servidor y no usa cookies, declarado en la política de privacidad §12) y tener un id estable
 * no cuesta nada.
 */
export function medirHito(
  evento: EventoDelNavegador,
  params: Record<string, unknown> = {},
): { eventId: string; attribution?: Record<string, unknown> } {
  const eventId = nuevoEventId();
  // El evento del navegador solo si el Pixel está cargado, y el Pixel solo carga con un
  // "aceptado" explícito: la compuerta está en `<MarketingPixel/>` y acá no se repite.
  if (pixelListo()) medir(evento, { params, eventId });
  const atribucion = parsearAtribucion(leerCookie(COOKIE_ATRIBUCION));
  const attribution = atribucionParaElApi(atribucion);
  return { eventId, ...(attribution ? { attribution } : {}) };
}
