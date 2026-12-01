/**
 * M1 — EL PIXEL DE META EN EL NAVEGADOR.
 *
 * Los eventos del navegador y los del servidor se mandan A PROPÓSITO los dos: el del navegador
 * se pierde con cualquier bloqueador o si la persona cierra la pestaña, y el del servidor no
 * lleva `_fbp` ni el user agent real. Juntos cubren los dos huecos — y Meta los une por el
 * `event_id`, que es la razón de que `nuevoEventId()` exista y de que ese id viaje también al
 * API: sin él, cada conversión se cuenta DOS veces y el costo por adquisición que se ve en el
 * panel es la mitad del real.
 *
 * Nada de esto carga sin un «aceptado» explícito. La compuerta está en `consentimiento.ts` y la
 * aplica `<MarketingPixel/>`; acá solo vive el cómo.
 */

/** Los eventos que dispara el navegador. Los del servidor van por CAPI. */
export const EVENTOS_DEL_NAVEGADOR = ["PageView", "ViewContent", "Lead", "CompleteRegistration", "InitiateCheckout"] as const;
export type EventoDelNavegador = (typeof EVENTOS_DEL_NAVEGADOR)[number];

/**
 * El rubro de una ruta de marketing, para `content_category`.
 *
 * Es lo que permite leer en Meta el costo por cliente POR RUBRO, que es la decisión que la pauta
 * necesita: con qué rubro seguir y cuál cortar. Las rutas que no son de un rubro (la portada, el
 * generador, el registro, los precios) no mandan `ViewContent`: ahí no hay un rubro que informar
 * y un `content_category` inventado ensucia el reporte para siempre.
 */
export const RUBRO_DE_RUTA: Record<string, string> = {
  "/barberias": "barberia",
  "/dental": "dental",
  "/estetica": "estetica",
  "/kinesiologia": "kinesiologia",
};

export function rubroDeRuta(pathname: string): string | null {
  const limpio = pathname.replace(/\/+$/, "") || "/";
  return RUBRO_DE_RUTA[limpio] ?? null;
}

declare global {
  interface Window {
    fbq?: ((...args: unknown[]) => void) & { queue?: unknown[]; loaded?: boolean; version?: string; callMethod?: unknown; push?: unknown };
    _fbq?: unknown;
  }
}

const URL_FBEVENTS = "https://connect.facebook.net/en_US/fbevents.js";

/** Un `event_id` nuevo. Es la llave con que Meta une el evento del navegador con el del servidor. */
export function nuevoEventId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* sigue al respaldo */
  }
  // Respaldo para navegadores viejos y para contextos no seguros (http), donde `randomUUID` no
  // existe. No tiene que ser criptográfico: tiene que ser distinto en cada evento.
  return `cv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Carga el Pixel e inicializa el id. IDEMPOTENTE: llamarla dos veces no duplica el script ni
 * vuelve a inicializar — un `init` repetido hace que Meta cuente dos veces cada `PageView`.
 */
export function cargarPixel(pixelId: string): void {
  if (typeof window === "undefined" || !pixelId) return;
  if (!window.fbq) {
    // El stub oficial: encola las llamadas hasta que el script termine de cargar, así que se
    // puede medir inmediatamente después de esta línea sin perder el primer evento.
    const n: any = function (...args: unknown[]) {
      n.callMethod ? n.callMethod.apply(n, args) : n.queue!.push(args);
    };
    n.push = n;
    n.loaded = true;
    n.version = "2.0";
    n.queue = [];
    window.fbq = n;
    if (!window._fbq) window._fbq = n;
    const s = document.createElement("script");
    s.async = true;
    s.src = URL_FBEVENTS;
    document.head.appendChild(s);
  }
  const w = window as Window & { __cvPixelId?: string };
  if (w.__cvPixelId === pixelId) return;
  w.__cvPixelId = pixelId;
  window.fbq?.("init", pixelId);
}

/** ¿Está cargado el Pixel? Lo usan las páginas para no armar un `event_id` que nadie va a usar. */
export function pixelListo(): boolean {
  return typeof window !== "undefined" && typeof window.fbq === "function";
}

/**
 * Dispara un evento. El `eventId` es opcional solo para `PageView`: en todo evento que también
 * manda el servidor es obligatorio, porque es lo único que evita contar la conversión dos veces.
 */
export function medir(evento: EventoDelNavegador, opts: { params?: Record<string, unknown>; eventId?: string } = {}): void {
  if (!pixelListo()) return;
  window.fbq?.("track", evento, opts.params ?? {}, opts.eventId ? { eventID: opts.eventId } : undefined);
}
