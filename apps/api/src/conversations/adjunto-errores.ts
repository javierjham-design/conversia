/**
 * Lo que lee el cliente cuando un adjunto de la bandeja no sale (prelanzamiento, dic-2026).
 *
 * El panel muestra el `message` del error tal cual. Antes salían frases sin salida («El canal no
 * tiene número de WhatsApp») y, cuando Meta rechazaba el archivo, su error crudo y en inglés
 * («Meta rechazó el archivo: "(#100) Param file must be…"»). Cada frase dice ahora qué pasó y qué
 * hacer; el detalle de Meta queda en el log del servidor, no en la pantalla. PURO.
 */
export const ERRORES_ADJUNTO = {
  invalido: "No pudimos leer el archivo. Vuelve a adjuntarlo.",
  muyGrande: "El archivo es demasiado grande (máximo 5 MB).",
  imagenNoAdmitida: "Esa imagen no se puede enviar: usa JPG, PNG o WebP.",
  sinCanal: "Esta conversación no tiene un canal conectado para responder. Revisa tus canales en Canales.",
  sinNumero: "Los archivos se envían solo en conversaciones de WhatsApp con un número conectado. Revisa tu número en Canales.",
  sinToken: "La conexión de WhatsApp de este canal no está completa. Reconéctala desde Canales y vuelve a enviar el archivo.",
} as const;

/**
 * La frase para un rechazo de Meta al subir el archivo. 190 y 102 son el token vencido o revocado
 * (se arregla reconectando); cualquier otro rechazo es del archivo. El `type` no sirve para
 * distinguirlos: Graph marca `OAuthException` también los errores de parámetros (#100).
 */
export function mensajeDeRechazoDeMeta(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  if (code === 190 || code === 102) return "La conexión de WhatsApp venció. Reconéctala desde Canales y vuelve a enviar el archivo.";
  return "WhatsApp no aceptó el archivo. Prueba con un JPG, PNG, WebP o PDF de menos de 5 MB.";
}
