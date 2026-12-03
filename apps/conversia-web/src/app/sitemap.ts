import type { MetadataRoute } from "next";

/** sitemap.xml — las páginas públicas que vale la pena que un buscador encuentre. */
const SITIO = process.env.NEXT_PUBLIC_SITE_URL || "https://conversia.cl";

export default function sitemap(): MetadataRoute.Sitemap {
  const paginas: Array<{ ruta: string; prioridad: number }> = [
    { ruta: "", prioridad: 1 },
    { ruta: "/precios", prioridad: 0.9 },
    { ruta: "/crear", prioridad: 0.8 },
    { ruta: "/registro", prioridad: 0.6 },
    { ruta: "/legal/terminos", prioridad: 0.3 },
    { ruta: "/legal/privacidad", prioridad: 0.3 },
  ];
  return paginas.map((p) => ({ url: `${SITIO}${p.ruta}`, changeFrequency: "weekly", priority: p.prioridad }));
}
