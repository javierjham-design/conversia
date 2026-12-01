/**
 * M3.5 — EL NAVEGADOR INTERNO DE INSTAGRAM Y FACEBOOK.
 *
 * Casi todo el tráfico de los anuncios llega **dentro** de la app de Instagram o de Facebook, no
 * en Chrome ni en Safari. Y ahí la ventana emergente de Meta —la del Embedded Signup, la única
 * forma de conectar WhatsApp— no funciona: la app la bloquea o la abre en un contenedor que no
 * puede devolverle el resultado a la página.
 *
 * Sin detectarlo, lo que la persona ve es un botón que no hace nada. Aprieta «Conectar WhatsApp»,
 * no pasa nada, lo intenta otra vez y se va. Es el último paso del embudo y el más caro de
 * perder: ya se registró, ya armó su bot, ya entendió el producto.
 *
 * Lo que se puede hacer es decírselo y darle salida: copiar el enlace para abrirlo en Chrome o
 * Safari, y mandárselo por correo y por WhatsApp para seguir en otro equipo.
 *
 * ## Cómo se detecta
 *
 * Por el user agent, que es lo único que hay. Las apps de Meta se marcan con `FBAN`/`FBAV`
 * (Facebook) e `Instagram` en el UA; TikTok con `BytedanceWebview`/`musical_ly`. No es perfecto
 * —un UA se puede falsear y las apps cambian—, así que el aviso **nunca bloquea**: se muestra
 * junto al botón, el botón sigue ahí, y quien esté en un navegador de verdad no pierde nada.
 * Un falso positivo cuesta un aviso de más; un falso negativo cuesta el cliente.
 */

export type NavegadorInterno = "instagram" | "facebook" | "tiktok" | "otro" | null;

/**
 * ¿Esta página corre dentro de la app de una red? Devuelve cuál, o `null`.
 *
 * PURA: recibe el user agent. Así se puede probar sin navegador y con los UA reales.
 */
export function navegadorInterno(ua: string | null | undefined): NavegadorInterno {
  const s = String(ua ?? "");
  if (!s) return null;
  // Instagram primero: su UA TAMBIÉN trae `FBAV`, así que mirando Facebook antes se le diría
  // «Facebook» a alguien que está en Instagram y el texto del aviso no calzaría con lo que ve.
  if (/\bInstagram\b/i.test(s)) return "instagram";
  if (/\bFBAN\b|\bFBAV\b|\bFB_IAB\b/i.test(s)) return "facebook";
  if (/BytedanceWebview|musical_ly|\bTikTok\b/i.test(s)) return "tiktok";
  // WebView genérico de Android (`; wv`) y el de iOS sin Safari: no son Chrome ni Safari.
  if (/Android.*;\s*wv\b/i.test(s)) return "otro";
  return null;
}

/** El nombre de la app, para hablarle a la persona de lo que tiene en la mano. */
export function nombreDelNavegador(cual: NavegadorInterno): string {
  switch (cual) {
    case "instagram":
      return "Instagram";
    case "facebook":
      return "Facebook";
    case "tiktok":
      return "TikTok";
    case "otro":
      return "esta app";
    default:
      return "";
  }
}

/**
 * El aviso que ve la persona. Dice QUÉ pasa, QUÉ hacer y en qué navegador.
 *
 * El navegador se nombra según el sistema: a alguien en un iPhone no se le dice «ábrelo en
 * Chrome», porque lo que tiene es Safari.
 */
export function avisoDeNavegadorInterno(cual: NavegadorInterno, ua?: string | null): { titulo: string; detalle: string } | null {
  if (!cual) return null;
  const esIOS = /iPhone|iPad|iPod/i.test(String(ua ?? ""));
  const navegador = esIOS ? "Safari" : "Chrome";
  return {
    titulo: `Conectar WhatsApp no funciona dentro de ${nombreDelNavegador(cual)}`,
    detalle:
      `${nombreDelNavegador(cual)} no deja abrir la ventana de Meta. Copia el enlace y ábrelo en ${navegador}: ` +
      "ahí vas a poder conectar tu número. También te lo podemos mandar por correo o por WhatsApp para que sigas en tu computador.",
  };
}
