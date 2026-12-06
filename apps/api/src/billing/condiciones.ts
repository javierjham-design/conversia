import {
  AUTO_RECARGA_DEFAULTS,
  COMPRA_MESES_DE_VIGENCIA,
  DIAS_DE_AVISO_DE_RENOVACION,
  RECARGAS_POR_DEFECTO,
} from "@conversia/agents";

/**
 * LAS CONDICIONES DE COBRO QUE VE EL CLIENTE EN SU PANEL (6-dic-2026).
 *
 * El dueño miró Cobros y le faltaba casi todo: los planes no decían cuántos créditos traían, ni
 * cuánto costaba la recarga de cada uno, ni cuánto duran los créditos, ni qué pasa si se acaban.
 * La página pública de precios lo explicaba; el panel —donde el cliente PAGA— no.
 *
 * Los números de esas condiciones son reglas que el sistema ya hace cumplir en otra parte: lo
 * comprado dura 12 meses (`vencimientoDeLoComprado`), la recarga automática se dispara bajo 50
 * créditos, el tope son 2 recargas al mes, la renovación se avisa 10 días antes (el worker) y la
 * cortesía es la de la política vigente (`platform_settings.aiCredits`). Escritos a mano en la
 * pantalla, el día que cambie uno el panel le promete al cliente una cosa y el cobro hace otra,
 * sin que ninguna prueba se caiga. Por eso los manda el servidor, desde las mismas constantes.
 */
export interface CondicionesDeCobro {
  /** Meses que duran los créditos COMPRADOS (recargas). Los del plan duran su período. */
  mesesDeLoComprado: number;
  /** Créditos de cortesía cuando el saldo llega a cero: el asistente no se corta de golpe. */
  graciaCreditos: number;
  /** La recarga automática compra cuando quedan menos de estos créditos. */
  umbralRecargaCreditos: number;
  /** Tope por defecto de la recarga automática, en recargas por mes calendario. */
  recargasDelTope: number;
  /** Con cuántos días de antelación se avisa el cobro de la renovación. */
  diasAvisoRenovacion: number;
}

/** Pura: la política vigente entra por parámetro (la lee el controlador, con su caché). */
export function condicionesDeCobro(politica: { graceCredits: number }): CondicionesDeCobro {
  return {
    mesesDeLoComprado: COMPRA_MESES_DE_VIGENCIA,
    graciaCreditos: politica.graceCredits,
    umbralRecargaCreditos: AUTO_RECARGA_DEFAULTS.umbralCreditos,
    recargasDelTope: RECARGAS_POR_DEFECTO,
    diasAvisoRenovacion: DIAS_DE_AVISO_DE_RENOVACION,
  };
}
