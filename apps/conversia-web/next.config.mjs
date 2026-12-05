/**
 * Conversia web (F3). App Next.js propia, design system aparte de apps/web. Habla con
 * la MISMA API (NEXT_PUBLIC_API_URL). Cabeceras de seguridad propias. Usa el SDK de
 * Meta (Embedded Signup de WhatsApp en /canales) y el de Google Identity Services
 * (botón "Continuar con Google" en /login).
 * @type {import('next').NextConfig}
 */
const api = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";
// Red de seguridad (hallazgo prod 17-oct-2026): si el build salió sin la variable, el
// runtime cae a la API pública (lib/api-base.ts) — la CSP debe permitirla SIEMPRE.
const prodApiFallback = "https://api-production-cf8e.up.railway.app";
const csp = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  // El host de la API va en img-src porque el LOGO del mini-sitio público se sirve desde ahí
  // (/public/n/:slug/logo). Sin esto el <img> lo bloquea la CSP y la página sale sin la marca
  // del cliente, en silencio y solo en producción. `blob:` cubre la vista previa del panel,
  // que pide la imagen con el token y la convierte en blob local.
  // M1 — `https://www.facebook.com` en img-src: el Pixel carga su imagen de seguimiento desde
  // ahí (y el `<noscript>` también). Sin esto la CSP la bloquea y los eventos del navegador
  // no salen — sin un solo error visible en la página, solo un aviso en la consola.
  `img-src 'self' data: blob: ${api} ${prodApiFallback} https://www.facebook.com https://graph.facebook.com https://*.fbcdn.net https://*.cdninstagram.com`,
  // D3 — las notas de voz y los videos se reproducen desde un `blob:` que arma el panel con
  // el archivo que baja de la API (el token va en la cabecera, así que no se puede poner la
  // URL directo en el `<audio>`). Sin `media-src`, el navegador cae a `default-src 'self'` y
  // BLOQUEA el blob: el reproductor se ve, el botón responde, y no suena nada. No da error
  // visible: solo una línea en la consola que nadie mira.
  "media-src 'self' blob:",
  "font-src 'self' data:",
  // accounts.google.com: la hoja de estilos del botón de Google (gsi/style). Bloqueada, el botón
  // salía sin su diseño y la consola de /login mostraba el error en cada visita.
  "style-src 'self' 'unsafe-inline' https://accounts.google.com",
  // 'unsafe-eval' SOLO en dev: el runtime de react-refresh de Next lo exige y sin él
  // la página queda sin hidratar (botones muertos). En producción NO se emite.
  // cloudflareinsights: beacon que inyecta Cloudflare en el dominio (evita el error de consola).
  // connect.facebook.net: SDK del Embedded Signup de WhatsApp — sin él, /canales no
  // puede abrir la ventana de Meta y la UI lo confundía con "popup bloqueado"
  // (hallazgo prod 18-oct-2026, con pantallazo de Javier; espeja la CSP de apps/web).
  // accounts.google.com: Google Identity Services (gsi/client) para el botón de login.
  `script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://connect.facebook.net https://accounts.google.com${process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : ""}`,
  // frame-src: iframes internos del SDK de Facebook (login/status) y de Google (botón GIS).
  // frame-ancestors sigue en 'none': nadie puede embeber NUESTRO panel.
  "frame-src 'self' https://www.facebook.com https://web.facebook.com https://staticxx.facebook.com https://accounts.google.com",
  `connect-src 'self' ${api} ${prodApiFallback} https://cloudflareinsights.com https://graph.facebook.com https://www.facebook.com https://accounts.google.com`,
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  // `microphone=(self)` y no `()`: Convi acepta notas de voz, y con la lista vacía el
  // navegador le niega el micrófono AL PROPIO SITIO sin preguntarle nada al dueño — el
  // botón de grabar quedaba muerto en producción, contestando siempre "revisa el permiso
  // del navegador" (donde no hay nada que revisar). `(self)` no concede nada: solo permite
  // PEDIRLO, y el permiso se lo sigue dando el dueño en el diálogo del navegador. La cámara
  // sigue apagada: las fotos entran por el selector de archivos, que usa la app del sistema.
  { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=(), browsing-topics=()" },
];

/**
 * M1 — RUTAS DE MARKETING: las únicas que miden.
 *
 * Tiene que coincidir con `RUTAS_DE_MARKETING` de `src/lib/consentimiento.ts`, que es la lista
 * que usa el componente del Pixel. Hay un test que lo exige: si se separan, o se mide una ruta
 * del panel (y ahí hay datos de clientes) o se deja de medir una de marketing sin que nadie lo
 * note hasta mirar la campaña.
 */
const RUTAS_DE_MARKETING_HEADERS = ["/", "/crear", "/registro", "/precios", "/barberias", "/dental", "/estetica", "/kinesiologia"];

/** Las páginas con «Continuar con Google». */
const RUTAS_CON_GOOGLE = ["/login", "/admin/login"];

/**
 * En estas rutas el referente se manda como ORIGEN.
 *
 * `strict-origin-when-cross-origin` manda solo el origen (`https://conversia.cl`), nunca la ruta
 * ni la query. El resto del sitio va con `no-referrer`, que es lo correcto para el panel y el
 * mini-sitio (`/n/*`): ahí hay datos de clientes y la ruta misma puede ser información
 * (`/conversaciones?c=<id>`). Pero dos tipos de página necesitan decir de dónde vienen:
 *
 * - Las de MARKETING: con `no-referrer` Meta recibe los eventos sin saber de dónde vienen y la
 *   atribución del anuncio se degrada.
 * - Las que tienen «Continuar con Google»: Google sirve su botón solo si el pedido dice de qué
 *   dominio viene. Con `no-referrer` contestaba 400 «The given origin is not allowed for the
 *   given client ID» y el botón quedaba como un cascarón que no abre nada (medido en Chrome el
 *   5-dic-2026, con la app de producción).
 */
const referenteComoOrigen = [{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" }];

const nextConfig = {
  // La regla no-restricted-imports (no importar apps/web) vive en .eslintrc.json y se
  // valida con el linter; no bloqueamos el build de Next por ESLint (no instalado aquí).
  eslint: { ignoreDuringBuilds: true },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // Las excepciones van DESPUÉS de `/:path*`: si varias reglas ponen la misma cabecera, Next
      // se queda con la ÚLTIMA (`resHeaders[key] = value`, en resolve-routes). Hasta el 5-dic-2026
      // iban antes, con un comentario que decía lo contrario, y producción servía `no-referrer` en
      // TODAS las rutas: ni la atribución de los anuncios (#675) ni el botón de Google funcionaban.
      // Lo prueba `src/lib/cabeceras-referente.test.ts` con el comparador de rutas de Next.
      ...[...RUTAS_DE_MARKETING_HEADERS, ...RUTAS_CON_GOOGLE].map((source) => ({ source, headers: referenteComoOrigen })),
      // HTML con TTL CORTO en el CDN (hallazgo prod 17-oct-2026): las páginas estáticas
      // salían con s-maxage=31536000 y Cloudflare servía versiones VIEJAS por meses tras
      // cada deploy. Los assets /_next/static quedan fuera (van versionados por hash y
      // pueden cachearse un año). Complemento operativo: regla de caché en Cloudflare
      // que haga bypass del HTML (ver RUNBOOK_GOLIVE_V2.md).
      {
        source: "/((?!_next/static|_next/image|favicon|.*\\.(?:png|jpg|svg|ico|woff2?)).*)",
        headers: [{ key: "Cache-Control", value: "public, max-age=0, s-maxage=60, stale-while-revalidate=300" }],
      },
    ];
  },
  // El alta de autoservicio (D7) y el bot comercial usan /registro (ES). Mantener /register
  // como alias por compatibilidad.
  async redirects() {
    return [{ source: "/register", destination: "/registro", permanent: true }];
  },
};

export default nextConfig;
