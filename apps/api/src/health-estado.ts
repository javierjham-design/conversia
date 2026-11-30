/**
 * Qué se publica de `/health/status` y a quién.
 *
 * Vive aparte del controlador a propósito: son funciones puras y así su guardián no tiene
 * que importar Nest, Prisma ni las colas para probarlas (ese grafo tarda minutos en
 * recolectarse y es justo lo que vuelve frágiles a las pruebas).
 */

/** Mapa de chequeos del estado profundo: por área, si está bien y el detalle interno. */
export type ChequeosDeEstado = Record<string, { ok: boolean; detail?: string | number }>;

/**
 * ¿Se le entrega el DETALLE a quien pregunta? Solo si `MONITOR_TOKEN` está configurado Y
 * el que llega coincide. Sin token configurado NO lo ve nadie: la defensa falla cerrada.
 *
 * Antes la condición era «si hay token configurado, exígelo», y en producción
 * `MONITOR_TOKEN` no está puesto —tiene `""` por defecto—, así que no exigía nada.
 * Comprobado el 30-nov-2026 contra producción: `/health/status` respondía 200 con todo el
 * detalle, sin credencial alguna.
 */
export function detalleAutorizado(monitorToken: string, token?: string): boolean {
  return monitorToken !== "" && token === monitorToken;
}

/**
 * Cuerpo de `/health/status`. El agregado `ok` y los booleanos por área van SIEMPRE: el
 * monitor externo y el humo diario (`smoke-prod`) los leen por su nombre, y no cuentan
 * nada de dentro. `checks` —estado de la base y de Redis, antigüedad del latido del
 * worker, trabajos fallidos, canales de WhatsApp conectados, y el mensaje de error del
 * motor cuando algo se cae— solo para quien se identifica.
 */
export function cuerpoDeEstado(checks: ChequeosDeEstado, conDetalle: boolean) {
  const cuerpo: {
    ok: boolean;
    whatsappTokenOk: boolean;
    dbRoleOk: boolean;
    aiOk: boolean;
    conviOk: boolean;
    checks?: ChequeosDeEstado;
  } = {
    ok: Object.values(checks).every((c) => c.ok),
    // Explícitos además del agregado: el humo diario los mira por su nombre, así que una
    // caída de estas áreas se ve aunque nadie esté leyendo `ok`.
    whatsappTokenOk: checks.whatsappToken?.ok ?? true,
    dbRoleOk: checks.dbRole?.ok ?? true,
    aiOk: checks.ai?.ok ?? true,
    conviOk: checks.convi?.ok ?? true,
  };
  if (conDetalle) cuerpo.checks = checks;
  return cuerpo;
}
