import "./globals.css";
import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import localFont from "next/font/local";
import { PROD_API_FALLBACK } from "@/lib/api-base";
import AvisoCookies from "@/components/AvisoCookies";
import MarketingPixel from "@/components/MarketingPixel";
import { guionDeArranque } from "@/lib/tema-publico";

// M3 — origen de la API (cross-origin) para preconectar y acelerar el primer fetch.
const API_ORIGIN = (() => {
  try {
    return new URL(process.env.NEXT_PUBLIC_API_URL || PROD_API_FALLBACK).origin;
  } catch {
    return "";
  }
})();

/*
 * A10 — tipografía del design system "Nocturna", servida desde el propio dominio (la CSP
 * del panel solo admite `font-src 'self'`).
 *
 * Los archivos viven en el repo (`./fonts`) en vez de pedírselos a Google en cada build:
 * `next/font/google` descarga y parsea el CSS de Google DURANTE el build, y cuando esa
 * respuesta no viene como el loader espera revienta con un `TypeError: Cannot read
 * properties of null (reading '1')` que no tiene nada que ver con el código. Era el flake
 * que obligaba a re-lanzar el job `build` cada varios PRs —incluido el de este cambio— y
 * convierte un verde en una moneda al aire. Ahora el build no sale a internet.
 *
 * Son las MISMAS fuentes: los woff2 variables del subconjunto latino que servía Google
 * (Inter v20, Fraunces v38). Para reemplazarlas: pedir el CSS de Google con un
 * `User-Agent` de Chrome, tomar la URL del bloque cuyo `unicode-range` incluye
 * U+0000-00FF y guardarla acá.
 *
 * Fraunces va en "swap", igual que Inter. M3 la había pasado a "optional" para que el titular
 * (el elemento LCP) pintara sin esperar la fuente, y el costo resultó ser la marca: con
 * "optional", si los 67 KB no llegan en ~100 ms la página se queda con Times New Roman PARA
 * SIEMPRE. Medido en producción el 3-dic-2026: 4 de 9 cargas en frío con red normal y 4 de 4
 * por 4G mostraban el logo, los precios y todos los títulos en Times, y la página siguiente
 * —ya con la fuente en caché— en Fraunces: la letra de la marca cambiaba dentro de la misma
 * visita. Con "swap" el titular igual pinta de inmediato con el respaldo, y el ajuste por
 * métricas (`adjustFontFallback`) hace que el cambio a Fraunces no mueva el diseño.
 * `adjustFontFallback` va explícito porque con fuentes locales no se puede deducir de la
 * familia: Fraunces es serif, Inter no.
 */
const fraunces = localFont({
  src: [
    { path: "./fonts/fraunces-latin-variable.woff2", weight: "100 900", style: "normal" },
    { path: "./fonts/fraunces-latin-variable-italic.woff2", weight: "100 900", style: "italic" },
  ],
  variable: "--font-fraunces",
  display: "swap",
  adjustFontFallback: "Times New Roman",
});
const inter = localFont({
  src: [{ path: "./fonts/inter-latin-variable.woff2", weight: "100 900", style: "normal" }],
  variable: "--font-inter",
  display: "swap",
  adjustFontFallback: "Arial",
});

export const metadata: Metadata = {
  // Las URL de las etiquetas para compartir (og:image…) tienen que ser ABSOLUTAS: el dominio
  // público de la vitrina, que es el que circula en las campañas.
  metadataBase: new URL("https://conversia.cl"),
  title: "Conversia",
  description: "Tu negocio, atendido. Conversia — atención por WhatsApp con IA.",
  // Lo que se ve al compartir un enlace (WhatsApp, Facebook, LinkedIn). La imagen la pone
  // `opengraph-image.tsx`. Antes no había nada y el enlace salía pelado.
  openGraph: {
    type: "website",
    siteName: "Conversia",
    locale: "es_CL",
    title: "Conversia — Tu negocio atendido en WhatsApp con IA",
    description: "Un asistente con IA que responde, agenda y cotiza por WhatsApp las 24 horas. Pruébalo gratis, sin tarjeta.",
  },
  twitter: { card: "summary_large_image" },
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Conversia", statusBarStyle: "black-translucent" },
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

// M3 — viewport-fit=cover es imprescindible para que env(safe-area-inset-*) tenga valor en
// iOS (si no, la tab bar queda bajo el home indicator). maximumScale alto = no bloquea zoom (a11y).
export const viewport: Viewport = { themeColor: "#0f2027", viewportFit: "cover", width: "device-width", initialScale: 1, maximumScale: 5 };

// A9 — registro del service worker (PWA instalable). Se ejecuta tras cargar; sin skipWaiting.
const swRegister = `if('serviceWorker' in navigator){window.addEventListener('load',function(){navigator.serviceWorker.register('/sw.js').catch(function(){});});}`;

// Aplica modo (claro/oscuro) y acento ANTES del paint para evitar flash. El panel nace en
// "Nocturna" y las páginas públicas en claro; la preferencia del visitante manda sobre las dos.
// La regla y la lista de rutas viven en `@/lib/tema-publico`, que además las PRUEBA ejecutando
// este mismo guion: una copia parecida escrita acá se desincroniza y la página sale del color
// equivocado sin que nada falle.
const bootstrap = guionDeArranque();

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // `suppressHydrationWarning`: el script en línea de abajo fija `data-theme`/`data-accent` en
    // <html> ANTES de que React hidrate (para que no parpadee el tema), así que el atributo del
    // servidor y el del navegador difieren a propósito. Solo afecta a los atributos de ESTE
    // elemento, no a sus hijos (recorrido QA, 12-dic-2026: un error de hidratación por página).
    <html lang="es" data-accent="menta" className={`${fraunces.variable} ${inter.variable}`} suppressHydrationWarning>
      <head>
        {API_ORIGIN ? (
          <>
            <link rel="preconnect" href={API_ORIGIN} crossOrigin="anonymous" />
            <link rel="dns-prefetch" href={API_ORIGIN} />
          </>
        ) : null}
        <script dangerouslySetInnerHTML={{ __html: bootstrap }} />
        <script dangerouslySetInnerHTML={{ __html: swRegister }} />
      </head>
      <body>
        {children}
        {/* M0 — el aviso de cookies. Va en el layout raíz pero se dibuja SOLO en las rutas de
            marketing (él mismo consulta la lista blanca de `consentimiento.ts`): el panel, el
            mini-sitio de cada cliente y el super admin no tienen medición publicitaria, así
            que ahí preguntar sería pedir permiso para algo que no se hace. */}
        <AvisoCookies />
        {/* M1 — el Pixel de Meta y la captura de atribución. Va en el layout raíz por la misma
            razón que el aviso —hay que medir la portada, el generador, los precios y las páginas
            de rubro, que no comparten layout— y se gatea solo: consulta la MISMA lista blanca y
            no carga nada sin un "aceptado" explícito. En `/n/*`, en el panel y en `/admin` no
            mide: ahí el visitante es el cliente final de nuestro cliente. */}
        <MarketingPixel />
      </body>
    </html>
  );
}
