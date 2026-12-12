import { json } from "express";

/**
 * RUTAS QUE RECIBEN ARCHIVOS EN BASE64 DENTRO DEL JSON.
 *
 * El tope global del cuerpo es 2 MB, pero estas rutas reciben un archivo codificado en base64
 * (que infla 4/3): una foto de 4 MB llega como ~5,5 MB de JSON. Con el tope global, la bandeja
 * —que deja elegir archivos de hasta 5 MB— respondía «Error 413» a todo adjunto de entre 1,5 y
 * 5 MB (recorrido QA, 12-dic-2026). Convi ya tenía su excepción por lo mismo.
 *
 * Van ANTES del parser global y acotadas a ESAS rutas: el que corre primero deja `req.body`
 * puesto y el global se saltea solo, así que ninguna otra ruta cambia de límite. El tope del
 * ARCHIVO (5 MB) lo sigue validando cada controlador.
 */
export const RUTAS_CON_ARCHIVOS = ["/assistant/message", "/conversations/:id/attachments"] as const;
/** 5 MB de archivo en base64 son ~6,7 MB de JSON: 7 MB deja el margen del resto del cuerpo. */
export const LIMITE_CON_ARCHIVOS = "7mb";
/** El de todas las demás rutas (el import CSV de contactos admite hasta 10 000 filas por POST). */
export const LIMITE_GENERAL = "2mb";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- la app de Nest y la de Express tipan `use` distinto
export function montarCuerposConArchivos(app: { use: (...args: any[]) => unknown }): void {
  for (const ruta of RUTAS_CON_ARCHIVOS) app.use(ruta, json({ limit: LIMITE_CON_ARCHIVOS }));
}
