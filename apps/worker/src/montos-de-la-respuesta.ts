import { montosDeDinero, sinMontosInventados } from "@conversia/agents";

/**
 * NI UNA CIFRA QUE EL NEGOCIO NO DIO, en la respuesta del bot (Conversia).
 *
 * Un estudio de abogados, en la prueba funcional del 3-dic-2026: «el costo total de un divorcio
 * puede oscilar entre $300.000 y $800.000». Nadie del negocio dio ese rango. La regla de las
 * guardas del núcleo lo pide, pero el modelo que inventa la cifra es el mismo que leería la
 * regla: esto la hace cumplir en el SERVIDOR, antes de enviar.
 *
 * Solo trabaja si la respuesta trae algún monto de dinero (la mayoría no trae ninguno y no cuesta
 * nada). Un negocio con CATÁLOGO arma totales con cantidades que no se pueden adivinar: ahí no se
 * toca. Si no se pueden leer los precios, tampoco: sin datos no se borra nada.
 */
export async function cuidarMontosDeLaRespuesta(
  respuesta: string,
  d: {
    toolEvents?: ReadonlyArray<{ output?: unknown }>;
    /** El prompt del agente y la conversación reciente. */
    textos: string[];
    precios: () => Promise<number[]>;
    conCatalogo: () => Promise<boolean>;
  },
): Promise<{ texto: string; quitados: number[] }> {
  if (!respuesta || !montosDeDinero(respuesta).length) return { texto: respuesta, quitados: [] };
  if (await d.conCatalogo().catch(() => true)) return { texto: respuesta, quitados: [] };
  const precios = await d.precios().catch(() => null);
  if (!precios) return { texto: respuesta, quitados: [] };
  const salidas = (d.toolEvents ?? []).map((e) => (typeof e.output === "string" ? e.output : JSON.stringify(e.output ?? "")));
  return sinMontosInventados(respuesta, { textos: [...d.textos, ...salidas], precios });
}
