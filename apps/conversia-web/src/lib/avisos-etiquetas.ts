/**
 * EL NOMBRE DE CADA AVISO EN «AJUSTES → NOTIFICACIONES».
 *
 * La lista se arma con el catálogo de eventos (`packages/notifications/src/catalog.ts`), cuyo
 * `title` es la PLANTILLA del aviso que se envía: «Nuevo mensaje de {contactName}». En la
 * pantalla de preferencias no hay ningún contacto con que rellenarla, así que el dueño leía la
 * llave entre llaves. Acá va el nombre de la CATEGORÍA, en castellano de mostrador; y si mañana
 * aparece un evento nuevo con plantilla, al menos se borran las llaves en vez de mostrarlas.
 */

const ETIQUETAS: Record<string, string> = {
  "message.received_human": "Mensajes nuevos en chats que atiendes tú",
  "message.received_ai": "Mensajes que contestó tu asistente",
  "conversation.unanswered": "Un cliente lleva rato sin respuesta",
  "conversation.assigned": "Te asignaron una conversación",
  "ai.escalation": "Tu asistente pidió ayuda de una persona",
  "lead.created": "Llegó un cliente nuevo de un anuncio",
};

/** Saca las `{variables}` de una plantilla y la preposición que queda colgando al final. */
function sinPlantilla(titulo: string): string {
  return titulo
    .replace(/\s*\{[^}]*\}/g, "")
    .replace(/\s+(de|del|a|al|en|para|con)\s*$/i, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function etiquetaDeAviso(evento: { key: string; title: string }): string {
  return ETIQUETAS[evento.key] ?? sinPlantilla(evento.title);
}
