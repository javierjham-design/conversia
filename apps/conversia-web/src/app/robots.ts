import type { MetadataRoute } from "next";

/**
 * robots.txt — antes respondía 404. Abre la VITRINA (portada, precios, el generador y los
 * textos legales) y cierra el panel: las pantallas de una cuenta no tienen nada que hacer en un
 * buscador y solo gastarían el presupuesto de rastreo.
 */
const SITIO = process.env.NEXT_PUBLIC_SITE_URL || "https://conversia.cl";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      allow: ["/", "/precios", "/crear", "/registro", "/legal/"],
      disallow: ["/admin", "/inicio", "/conversaciones", "/clientes", "/agenda", "/caja", "/cobros", "/canales", "/mini-sitio", "/ajustes", "/verify", "/baja", "/recuperar"],
    },
    sitemap: `${SITIO}/sitemap.xml`,
  };
}
