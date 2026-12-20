/** Nombre corto de cada bandera del juez (rúbrica en packages/agents/src/quality-rubric.ts). */
export const BANDERA: Record<string, string> = {
  no_responde_la_pregunta: "No responde la pregunta",
  precio_inventado: "Precio inventado",
  informacion_inventada: "Información inventada",
  dice_no_saber_teniendo_el_dato: "Dice no saber teniendo el dato",
  derivacion_no_ejecutada: "Derivación no ejecutada",
  herramienta_fallida_sin_aviso: "Herramienta fallida sin aviso",
  bucle_o_repeticion: "Bucle o repetición",
  respuesta_vacia_o_cortada: "Respuesta vacía o cortada",
  idioma_o_tono: "Idioma o tono",
  demasiado_larga: "Demasiado larga",
  cierre_sin_siguiente_paso: "Cierre sin siguiente paso",
};
