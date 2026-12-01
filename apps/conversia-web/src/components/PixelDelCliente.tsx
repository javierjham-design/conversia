"use client";
import { useEffect } from "react";
import { cargarPixel } from "@/lib/pixel";

/* MEDICIÓN DEL CLIENTE — el Pixel DEL NEGOCIO en su mini-sitio público (`/n/<slug>`).
 *
 * Esto NO es el Pixel de Conversia. Son dos medidores distintos y no se tocan: el nuestro
 * (`MarketingPixel`) solo se enciende en la lista blanca de rutas de marketing, y `/n/*` queda
 * fuera a propósito —ahí el visitante es el cliente final de NUESTRO cliente—. Este se carga
 * únicamente acá, y solo si el negocio cargó su número en Ajustes › Medición de anuncios.
 *
 * Qué manda, y por qué solo esto:
 *  - `PageView` al abrir: es lo que Meta necesita para armar públicos y retargeting.
 *  - `Contact` al tocar «WhatsApp»: el estándar de Meta para «empezó una conversación».
 *
 * `Lead` NO se manda desde acá a propósito. Un clic no es un cliente: buena parte rebota sin
 * escribir nunca. El `Lead` lo manda el SERVIDOR cuando la conversación existe de verdad
 * (`processCapiJob`, regla `lead.created`), y eso además sobrevive al bloqueador de anuncios.
 * Si los dos mandaran `Lead`, el negocio vería el doble de clientes de los que tiene y
 * ajustaría su pauta contra un número inflado — peor que no medir.
 *
 * Se usa `trackSingle` y no `track`: `track` le manda el evento a TODOS los pixeles
 * inicializados en la página. Hoy no hay forma de llegar al mini-sitio con el nuestro
 * encendido (el pie a conversia.cl abre pestaña nueva), pero si algún día la hubiera, `track`
 * mandaría las visitas de un cliente a nuestro conjunto de datos y las nuestras al suyo, sin
 * que nada se viera roto. `trackSingle` nombra el destino y eso no puede pasar.
 */
export function PixelDelCliente({ pixelId }: { pixelId: string | null | undefined }) {
  useEffect(() => {
    // Solo dígitos: el ID lo escribió el cliente en su panel y de acá va a un `<script>` de
    // Meta. La validación también está en el servidor (zod); esta es la última puerta.
    if (!pixelId || !/^[0-9]{8,24}$/.test(pixelId)) return;
    cargarPixel(pixelId);
    window.fbq?.("trackSingle", pixelId, "PageView");

    // El CTA de WhatsApp lo pinta el servidor como un `<a>` normal, así que el evento se
    // engancha en el documento en vez de envolver el botón: así el mini-sitio sigue
    // renderizándose en el servidor —que es lo que le da el SEO— en vez de volverse cliente.
    const alClic = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.("a");
      const href = a?.getAttribute("href") ?? "";
      if (/^https?:\/\/(wa\.me|api\.whatsapp\.com)/.test(href)) {
        window.fbq?.("trackSingle", pixelId, "Contact");
      }
    };
    // En captura: escuchando en burbuja, la navegación puede empezar antes de que el evento
    // salga. `fbq` encola de forma sincrónica, así que con esto alcanza.
    document.addEventListener("click", alClic, true);
    return () => document.removeEventListener("click", alClic, true);
  }, [pixelId]);

  return null;
}
