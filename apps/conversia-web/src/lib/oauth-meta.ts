/**
 * «CONECTAR CON META» LIGADO A ESTE NAVEGADOR (prelanzamiento, 12-dic-2026).
 *
 * Al pedir la autorización, la API le entrega a ESTE panel un nonce de un solo uso; en el `state`
 * que viaja a Meta va su hash. Al volver, `/oauth/meta` manda el nonce con la sesión del usuario y
 * la API recién ahí canjea el código. Un enlace de autorización ajeno no sirve: el navegador de
 * quien lo abre no tiene el nonce. Va en `sessionStorage` (por pestaña): no sobrevive a cerrar la
 * pestaña ni se comparte con otra.
 */
export const CLAVE_NONCE_META = "cv_oauth_meta_nonce";

type Almacen = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const almacen = (): Almacen | null => {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
};

export function guardarNonceMeta(nonce: string, a: Almacen | null = almacen()): void {
  try {
    a?.setItem(CLAVE_NONCE_META, nonce);
  } catch {
    /* sin almacenamiento: la vuelta dirá «se abrió en otro navegador» */
  }
}

/** Lee y BORRA: el nonce sirve una vez. */
export function tomarNonceMeta(a: Almacen | null = almacen()): string | null {
  try {
    const n = a?.getItem(CLAVE_NONCE_META) ?? null;
    a?.removeItem(CLAVE_NONCE_META);
    return n;
  } catch {
    return null;
  }
}

/**
 * Qué se le dice al cliente al volver de Meta (`?meta=`), en español y con qué hacer. `null` = no
 * hay nada que decir (todavía no volvió, o volvió bien y las páginas se están cargando).
 */
export function mensajeDeVueltaMeta(meta: string | null, paginas?: number): string | null {
  switch (meta) {
    case "denied":
      return "Cancelaste la conexión en Meta. Cuando quieras, vuelve a intentarlo.";
    case "invalid":
      return "La conexión tardó demasiado o se abrió en otro navegador. Vuelve a intentarlo desde aquí.";
    case "permisos":
      return "Faltaron permisos en la ventana de Meta. Vuelve a intentarlo y acepta los de mensajes: sin ellos no podemos recibir tus DM.";
    case "error":
      return "No pudimos completar la conexión con Meta. Reintenta; si vuelve a fallar, pídele ayuda al asistente.";
    case "ok":
      return paginas === 0
        ? "Meta no nos entregó ninguna página. Revisa que seas administrador de la página y que esté vinculada a tu Instagram profesional, y vuelve a conectar."
        : null;
    default:
      return null;
  }
}

/** Lee SIN borrar (si la sesión venció y hay que pasar por el login, el nonce tiene que seguir ahí). */
export function leerNonceMeta(a: Almacen | null = almacen()): string | null {
  try {
    return a?.getItem(CLAVE_NONCE_META) ?? null;
  } catch {
    return null;
  }
}
