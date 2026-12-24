/**
 * L1 (dic-2026) — el diagnóstico de «por qué no respondió el bot» se mudó a `@conversia/agents`: lo usa
 * también el worker, para que Convi le diga al dueño la causa en el mismo mensaje en que le avisa de un
 * cliente esperando. Este archivo queda para no cambiarle el import a quien ya lo usaba.
 */
export { esBloqueoDePagoDeMeta, porQueNoRespondio, VENTANA_HORAS, type CausaDelSilencio, type Diagnostico, type EntradaDelDiagnostico } from "@conversia/agents";
