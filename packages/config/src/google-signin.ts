/**
 * «Continuar con Google»: qué app de Google se usa según quién pide el botón.
 *
 * La app de siempre (`GOOGLE_CLIENT_ID`) es la de TuBot. Si Conversia tiene la suya
 * (`GOOGLE_CLIENT_ID_CONVERSIA`), su panel usa esa y la pantalla de Google dice «Conversia» en vez
 * de «Ir a TuBot». Si no la tiene, usa la de siempre.
 *
 * El 4-dic-2026 (#692) el panel de Conversia pasó a usar SOLO su app propia y, como no estaba
 * cargada, el botón desapareció del login: lo notó el dueño al día siguiente. La marca ajena en la
 * pantalla de Google es un defecto de presentación; quitarle la puerta a quien entra por ahí es
 * peor. El botón no depende de que exista la app propia.
 *
 * OJO: la app de siempre solo funciona en un dominio que esté en sus «Orígenes autorizados de
 * JavaScript» (Google Cloud → Credenciales). Si no está, el botón se ve pero Google rechaza el
 * ingreso. Lo vigila el humo de producción (`tools/sim/smoke-prod.mjs`, 13-google).
 *
 * Puro (recibe el entorno): la misma decisión sirve al botón y a la validación del token.
 */
export type GoogleSignInEnv = { GOOGLE_CLIENT_ID: string; GOOGLE_CLIENT_ID_CONVERSIA: string };

export function googleSignInClientId(env: GoogleSignInEnv, brand: string, para: "panel" | "consola"): string {
  if (para === "panel" && brand === "conversia" && env.GOOGLE_CLIENT_ID_CONVERSIA) return env.GOOGLE_CLIENT_ID_CONVERSIA;
  return env.GOOGLE_CLIENT_ID ?? "";
}
