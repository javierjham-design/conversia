/**
 * Cabeceras de seguridad del panel (ASVS 14.4 / OWASP Secure Headers).
 * CSP moderada compatible con Next 15 (app router usa estilos/inline propios).
 * Endurecer script-src con nonces es tarea de SECURITY_ROADMAP.
 * @type {import('next').NextConfig}
 */
// Orígenes de terceros permitidos SOLO para los SDK de autenticación:
//  - Facebook (WhatsApp Embedded Signup): connect.facebook.net + popup www.facebook.com
//  - Google (Sign-In / GIS): accounts.google.com + apis.google.com
const csp = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  // Meta CDN: fotos de perfil de páginas/cuentas IG/remitentes e imágenes de
  // anuncios CTWA (scontent-*.fbcdn.net, *.cdninstagram.com, lookaside.fbsbx.com;
  // graph.facebook.com/{id}/picture redirige a esos CDN).
  "img-src 'self' data: blob: https://*.gstatic.com https://*.googleusercontent.com https://*.fbcdn.net https://*.cdninstagram.com https://*.fbsbx.com https://graph.facebook.com",
  "font-src 'self' data:",
  // Next inyecta estilos/inline bootstrap; se permite inline sólo aquí
  // accounts.google.com: la hoja de estilos del botón de Google (`/gsi/style`). Sin ella la CSP la
  // bloqueaba en el login (5-dic-2026).
  "style-src 'self' 'unsafe-inline' https://accounts.google.com",
  "script-src 'self' 'unsafe-inline' https://connect.facebook.net https://accounts.google.com https://apis.google.com",
  // Iframes de los SDK (botón de Google, diálogos de Meta)
  "frame-src 'self' https://www.facebook.com https://web.facebook.com https://staticxx.facebook.com https://accounts.google.com https://content.googleapis.com",
  // El panel habla con la API por su proxy same-origin (/backend/*) + los SDK de auth
  "connect-src 'self' https://graph.facebook.com https://www.facebook.com https://accounts.google.com",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), browsing-topics=()" },
  // allow-popups: necesario para los popups de OAuth (FB.login / Google Sign-In)
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
];

/**
 * Las páginas con «Continuar con Google» mandan el referente como ORIGEN (solo
 * `https://tubot.cl`, nunca la ruta ni la query). Google sirve su botón solo si el pedido dice
 * de qué dominio viene: con el `no-referrer` del resto del sitio contestaba 400 «The given origin
 * is not allowed for the given client ID» y el botón quedaba como un cascarón que no abre nada
 * (medido en Chrome el 5-dic-2026, con la app de producción).
 */
const RUTAS_CON_GOOGLE = ["/login", "/admin/login"];

const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false, // no revelar "X-Powered-By: Next.js"
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      // DESPUÉS de `/:path*`: si varias reglas ponen la misma cabecera, Next se queda con la ÚLTIMA.
      ...RUTAS_CON_GOOGLE.map((source) => ({ source, headers: [{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" }] })),
      // Super Admin: no indexar / no descubrir por buscadores (capa 1 de "no descubrible";
      // el perímetro real (Cloudflare Access/IP allowlist) es pendiente — ver SUPER_ADMIN_SECURITY.md).
      { source: "/admin/:path*", headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" }] },
    ];
  },
};

export default nextConfig;
