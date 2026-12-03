import { BadRequestException } from "@nestjs/common";

/**
 * «EL COBRO NO ESTÁ CONFIGURADO» — dicho con la pantalla que de verdad existe en cada marca.
 *
 * El aviso mandaba a «Configuración → Cobros», que es la pantalla de TuBot. En Conversia no
 * existe: ahí «Cobros» es lo que Conversia le cobra al dueño (su plan), y el cobro a SUS
 * clientes vive en Caja → Cobrar a clientes. Un dueño de Conversia que apretaba «Link de
 * pago» en la bandeja terminaba buscando una pantalla que no está.
 *
 * Además del texto viaja un `code` estable: el panel no adivina por el texto si tiene que
 * ofrecer el botón para ir a configurarlo.
 */

export const CODIGO_COBRO_NO_LISTO = "charging_not_configured";

/** La pantalla de Conversia donde el dueño activa el cobro a sus clientes. */
export const PANTALLA_COBRAR_CONVERSIA = "/caja/cobrar";

export type MotivoCobroNoListo = "apagado" | "sin_llaves_flow" | "sin_llaves_getnet";

export function avisoCobroNoListo(marca: string, motivo: MotivoCobroNoListo): string {
  if (marca === "conversia") {
    if (motivo === "apagado") return "Todavía no activas el cobro a tus clientes. Actívalo en Caja → Cobrar a clientes.";
    const proveedor = motivo === "sin_llaves_getnet" ? "Getnet" : "Flow";
    return `Faltan tus llaves de ${proveedor}. Pégalas en Caja → Cobrar a clientes.`;
  }
  // TuBot: los textos de siempre, letra por letra.
  if (motivo === "apagado") return "El cobro no está configurado. Actívalo en Configuración → Cobros.";
  return motivo === "sin_llaves_getnet" ? "Primero guarda tus credenciales de Getnet." : "Primero guarda tus credenciales de Flow.";
}

/** El 400 con el mismo cuerpo que arma Nest (statusCode/message/error) más el `code`. */
export function errorCobroNoListo(marca: string, motivo: MotivoCobroNoListo): BadRequestException {
  return new BadRequestException({
    statusCode: 400,
    message: avisoCobroNoListo(marca, motivo),
    error: "Bad Request",
    code: CODIGO_COBRO_NO_LISTO,
  });
}
