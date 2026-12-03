/**
 * COBRAR POR WHATSAPP — cuándo el asistente de un cliente puede mandar un link de pago.
 *
 * Lo que estaba roto: la vitrina de Conversia promete «Cobra por WhatsApp» y el plan dice
 * «Plantillas y cobros por WhatsApp», pero la herramienta `enviarLinkDePago` solo llegaba al
 * modelo si la VERSIÓN del agente la traía en su lista de tools. Ninguna plantilla de rubro la
 * trae y en Conversia solo el Super Admin edita tools, así que un dueño podía dejar Flow
 * configurado y su asistente seguía sin poder cobrar un peso.
 *
 * En Conversia manda el interruptor DEL DUEÑO (Caja → Cobrar a clientes): con el cobro
 * encendido Y las llaves del proveedor elegido guardadas, el turno suma la herramienta y las
 * indicaciones; si falta cualquiera de las dos, la QUITA aunque la versión la traiga. Ofrecer
 * un link que va a fallar es peor que no ofrecerlo: el cliente final queda esperando un pago
 * que no puede hacer.
 *
 * TuBot no cambia: ahí la herramienta la sigue decidiendo la versión del agente, y el bloque
 * de indicaciones sale con el mismo texto de siempre.
 *
 * Puro a propósito (sin BD): el turno lee la configuración y las llaves, esto decide, y
 * `cobro-del-turno.test.ts` encierra la tabla completa.
 */

export const TOOL_LINK_DE_PAGO = "enviarLinkDePago";

/** Lo que el dueño guardó en `organization.settings.charging` (sin tipar: viene de un Json). */
export interface ConfigDeCobro {
  enabled?: unknown;
  provider?: unknown;
  instructions?: unknown;
}

/** Qué llaves de cobro tiene guardadas la cuenta (solo presencia: nunca los valores). */
export interface LlavesDeCobro {
  flow: boolean;
  getnet: boolean;
}

export interface CobroDelTurno {
  /** Las tools que se le exponen al modelo en este turno. */
  herramientas: string[];
  /** Bloque para el prompt de sistema ("" si no va nada). */
  bloque: string;
}

/** ¿El dueño dejó el cobro listo para usarse? Encendido + llaves del proveedor ELEGIDO. */
export function cobroListo(cobro: ConfigDeCobro | null | undefined, llaves: LlavesDeCobro): boolean {
  if (cobro?.enabled !== true) return false;
  // Mismo criterio que `enviarLinkDePago`: todo lo que no sea "getnet" se cobra con Flow.
  return cobro.provider === "getnet" ? llaves.getnet : llaves.flow;
}

function instruccionesDe(cobro: ConfigDeCobro | null | undefined): string {
  return typeof cobro?.instructions === "string" ? cobro.instructions.trim() : "";
}

/**
 * Las reglas van SIEMPRE, aunque el dueño no haya escrito indicaciones: sin ellas el modelo
 * tiene la herramienta a mano y nada que le diga de dónde sale el monto, y un monto inventado
 * es plata mal cobrada a un cliente real.
 */
function bloqueConversia(instrucciones: string): string {
  return (
    `\n\n## Cobros con link de pago (los activó el negocio)\n` +
    `Puedes cobrar por WhatsApp con ${TOOL_LINK_DE_PAGO}: el link es de la cuenta de pagos del propio negocio.\n` +
    `- Genera el link SOLO cuando el cliente ya confirmó qué va a pagar y por cuánto.\n` +
    `- El monto tiene que salir de un precio que te conste (servicios, catálogo o las indicaciones del negocio). Si no sabes el monto exacto, NO lo inventes ni lo estimes: dile que el equipo le confirma el valor.\n` +
    `- Al enviarlo, di siempre el monto y el concepto.` +
    (instrucciones ? `\n### Indicaciones del negocio para cobrar\n${instrucciones}` : "")
  );
}

export function decidirCobroDelTurno(input: {
  /** `brandOf(org).key`. */
  marca: string;
  /** Las tools de la versión publicada del agente. */
  herramientas: string[];
  cobro: ConfigDeCobro | null | undefined;
  llaves: LlavesDeCobro;
}): CobroDelTurno {
  const instrucciones = instruccionesDe(input.cobro);
  const laTrae = input.herramientas.includes(TOOL_LINK_DE_PAGO);

  if (input.marca !== "conversia") {
    // TuBot: idéntico a como era. La versión decide la tool; el bloque solo si la trae.
    return {
      herramientas: input.herramientas,
      bloque: laTrae && instrucciones ? `\n\n## Cobros (link de pago) — indicaciones del negocio\n${instrucciones}` : "",
    };
  }

  if (!cobroListo(input.cobro, input.llaves)) {
    return { herramientas: laTrae ? input.herramientas.filter((t) => t !== TOOL_LINK_DE_PAGO) : input.herramientas, bloque: "" };
  }
  return {
    herramientas: laTrae ? input.herramientas : [...input.herramientas, TOOL_LINK_DE_PAGO],
    bloque: bloqueConversia(instrucciones),
  };
}
