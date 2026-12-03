/**
 * UN AVISO ARRIBA A LA VEZ.
 *
 * El panel tiene dos avisos en el flujo, sobre el contenido de TODA pantalla: «confirma tu
 * correo» y «activa Face ID». Salían los dos juntos: en un teléfono de 844px se comían ~210px
 * en cada pantalla y empujaban la bandeja fuera de la vista. Ahora se muestra uno solo, por
 * orden de importancia:
 *
 *  1. El correo sin confirmar (es la seguridad de la cuenta y la vía para recuperarla).
 *  2. Face ID — solo cuando el del correo no corresponde o el dueño lo cerró por esta sesión.
 *
 * Mientras no se sabe si el correo está confirmado, no se muestra NINGUNO: si no, el de Face ID
 * aparecería medio segundo y lo empujaría el del correo, que es el salto que se quería evitar.
 *
 * El «Ahora no» del correo dura la SESIÓN (vuelve al abrir el navegador: confirmar el correo
 * importa). El de Face ID es para siempre en el aparato y vive en `passkey-aparato.ts`.
 */

export type EstadoCorreo = "cargando" | "sin_confirmar" | "confirmado" | "oculto";
export type AvisoSuperior = "correo" | "passkey" | null;

export function avisoQueToca(correo: EstadoCorreo): AvisoSuperior {
  if (correo === "cargando") return null;
  if (correo === "sin_confirmar") return "correo";
  return "passkey";
}

const CLAVE = "cv_aviso_correo_oculto";

/** En ventana privada `sessionStorage` puede TIRAR: el aviso vuelve a salir, nada más. */
export function correoOcultoEnEstaSesion(): boolean {
  try {
    return sessionStorage.getItem(CLAVE) === "1";
  } catch {
    return false;
  }
}

export function ocultarCorreoEnEstaSesion(): void {
  try {
    sessionStorage.setItem(CLAVE, "1");
  } catch {
    /* sin almacenamiento: se oculta igual hasta recargar */
  }
}

/** Lo que dice `/auth/me` traducido a estado (puro: se prueba con tabla). */
export function estadoDelCorreo(emailVerified: boolean | undefined | null, ocultoEnSesion: boolean): EstadoCorreo {
  if (emailVerified !== false) return "confirmado"; // verificado, o la API no lo informa: no se molesta
  return ocultoEnSesion ? "oculto" : "sin_confirmar";
}
