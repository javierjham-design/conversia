/**
 * «Continuar con Google»: qué app de Google se usa según quién pide el botón.
 *
 * La app de siempre (`GOOGLE_CLIENT_ID`) es la de TuBot. Revisión del 4-dic-2026, antes de las
 * campañas: en el ingreso de Conversia (app.conversia.cl/login) el botón abría la pantalla de
 * Google con «Ir a TuBot» y las políticas de TuBot, y el botón de Google respondía 400 «origin
 * not allowed». Un prospecto de la campaña veía la marca de otro producto en la puerta de entrada.
 *
 * Por eso el panel de Conversia usa SOLO su propia app (`GOOGLE_CLIENT_ID_CONVERSIA`), sin caer
 * a la de TuBot: si no está cargada, el botón no se muestra y quedan el correo y Face ID. La
 * consola del super admin la usa solo el dueño y sigue con la app de siempre.
 *
 * Puro (recibe el entorno): la misma decisión sirve al botón y a la validación del token.
 */
export type GoogleSignInEnv = { GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_ID_CONVERSIA: string };

export function googleSignInClientId(env: GoogleSignInEnv, brand: string, para: "panel" | "consola"): string {
  if (para === "consola") return env.GOOGLE_CLIENT_ID ?? "";
  return (brand === "conversia" ? env.GOOGLE_CLIENT_ID_CONVERSIA : env.GOOGLE_CLIENT_ID) ?? "";
}
