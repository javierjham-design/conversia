/**
 * PRECIOS DE RESPALDO de la página pública y del panel.
 *
 * La página de precios y `/inicio` piden los precios al servidor. Si esa llamada no llega
 * —red del visitante, api reiniciándose, un deploy a mitad de camino— igual hay que mostrar
 * algo: una sección de precios vacía en la landing es peor que un número de hace un rato.
 *
 * El problema de un respaldo es que es el MISMO HECHO escrito dos veces: el día que el dueño
 * cambie un precio en `packages/database/seeds/creditos-catalogo.json`, este archivo queda
 * mintiendo y nadie se entera, porque solo aparece cuando algo falla — justo cuando nadie
 * está mirando. Por eso vive acá, en un solo lugar y exportado: `precios-respaldo.test.ts`
 * lo compara contra el catálogo y se cae si se separan.
 *
 * NO se importa el catálogo directamente: es un JSON del paquete de base de datos y
 * arrastrarlo al bundle del navegador mete al cliente precios de planes que no le tocan.
 * Acá van solo los números que la web pública muestra.
 *
 * CATÁLOGO v3 (30-nov-2026): tres planes prepagados con su propia recarga de 400 créditos.
 * Ya no hay packs de volumen.
 */

/** Una recarga de 400 créditos, con el precio que le toca a su plan. */
export interface RecargaRespaldo {
  code: string;
  name: string;
  credits: number;
  priceClp: number;
}

/** Un plan del catálogo v3, tal como lo muestra la web si la api no contesta. */
export interface PlanRespaldo {
  code: string;
  name: string;
  priceClp: number;
  creditos: number;
  periodDays: number;
  highlight: boolean;
  recarga: RecargaRespaldo;
}

/**
 * Los TRES planes, en orden de período. El trimestral es el destacado: lo decide el dato
 * (`highlight`), no la página, para que el dueño pueda cambiarlo sin desplegar.
 */
export const PLANES_RESPALDO: readonly PlanRespaldo[] = [
  {
    code: "conversia_creditos_base",
    name: "Mensual",
    priceClp: 34_990,
    creditos: 400,
    periodDays: 30,
    highlight: false,
    recarga: { code: "conversia-rec-mensual", name: "Recarga 400 créditos · Mensual", credits: 400, priceClp: 34_990 },
  },
  {
    code: "conversia_creditos_bimestral",
    name: "Bimestral",
    priceClp: 69_990,
    creditos: 800,
    periodDays: 60,
    highlight: false,
    recarga: {
      code: "conversia-rec-bimestral",
      name: "Recarga 400 créditos · Bimestral",
      credits: 400,
      priceClp: 34_990,
    },
  },
  {
    code: "conversia_creditos_trimestral",
    name: "Trimestral",
    priceClp: 74_990,
    creditos: 1200,
    periodDays: 90,
    highlight: true,
    recarga: {
      code: "conversia-rec-trimestral",
      name: "Recarga 400 créditos · Trimestral",
      credits: 400,
      priceClp: 24_990,
    },
  },
] as const;

/**
 * El plan de ENTRADA (el mensual). Conserva el código `..._base` porque hay suscripciones
 * vivas apuntando ahí; lo que cambió es el precio y los créditos, no la llave.
 */
export const BASE_RESPALDO = { priceClp: 34_990, creditos: 400 } as const;

/** Créditos de regalo de la prueba (los muestra la landing y una pregunta frecuente). */
export const PRUEBA_RESPALDO_CREDITOS = 200;

/**
 * Las recargas, en el orden en que se muestran. Reemplazan a los cuatro packs de volumen, que
 * el dueño eliminó el 30-nov: todas son de 400 créditos y lo único que cambia es el precio
 * según el plan, así que acá NO hay bono que anunciar — los 400 créditos son los mismos.
 */
export const PACKS_RESPALDO = PLANES_RESPALDO.map((p) => p.recarga);

/**
 * Créditos por conversación del estimador. El servidor lo manda junto con los packs
 * (`creditosPorConversacion`); esto es solo el respaldo, y tiene que ser el mismo número que
 * usa el medidor del panel o la landing promete un alcance distinto del que el cliente verá
 * adentro.
 */
export const CREDITOS_POR_CONVERSACION_RESPALDO = 4.5;
