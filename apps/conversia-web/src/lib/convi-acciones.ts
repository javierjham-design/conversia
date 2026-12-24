import type { AssistantAction, EstadoDePropuesta } from "./copilot-actions";

/** L1 — una propuesta de Convi en el chat: lo que muestra sus botones (o cómo terminó). */
export type PropuestaEnElChat = { id: string; etiqueta: string; estado: EstadoDePropuesta };

/** La tarjeta de un caso de soporte en el chat. */
export type CasoDeSoporte = { codigo: string; estado: "abierto" | "respondido"; titulo?: string };

/**
 * Reparte las acciones de un mensaje de Convi en lo que se DIBUJA de forma distinta.
 *
 * Existe porque el widget se quedaba con `actions.filter(a => a.type === "button")` al cargar el
 * historial y con `find(confirm)` al responder: todo lo demás desaparecía sin ruido. Así se
 * perdían la segunda confirmación de un turno (M6) y la tarjeta con el código del caso (M2), que
 * tiene que seguir ahí cuando el dueño reabre el chat mañana para dictarle el código al equipo.
 */
export function separarAcciones(actions: unknown): {
  /** Las que la UI EJECUTA (navegar, resaltar, celebrar, refrescar). */
  ejecutar: AssistantAction[];
  botones: Extract<AssistantAction, { type: "button" }>[];
  confirmaciones: { id: string; texto: string }[];
  casos: CasoDeSoporte[];
  /** L1 — las propuestas de Convi. A diferencia de las confirmaciones, SÍ vuelven al recargar. */
  propuestas: PropuestaEnElChat[];
} {
  const lista = Array.isArray(actions) ? (actions as AssistantAction[]).filter((a) => a && typeof a === "object" && typeof a.type === "string") : [];
  const casos: CasoDeSoporte[] = [];
  for (const a of lista) {
    if (a.type !== "ticket" || !a.codigo) continue;
    // Un mismo caso una sola vez por mensaje.
    if (!casos.some((c) => c.codigo === a.codigo)) casos.push({ codigo: a.codigo, estado: a.estado === "respondido" ? "respondido" : "abierto", ...(a.titulo ? { titulo: a.titulo } : {}) });
  }
  return {
    ejecutar: lista.filter((a) => a.type === "navigate" || a.type === "highlight" || a.type === "celebrate" || a.type === "checklist_refresh"),
    botones: lista.filter((a): a is Extract<AssistantAction, { type: "button" }> => a.type === "button"),
    confirmaciones: lista
      .filter((a): a is Extract<AssistantAction, { type: "confirm" }> => a.type === "confirm" && !!a.id)
      .map((a) => ({ id: a.id, texto: a.texto })),
    casos,
    propuestas: lista
      .filter((a): a is Extract<AssistantAction, { type: "propuesta" }> => a.type === "propuesta" && !!a.id)
      .filter((a, i, arr) => arr.findIndex((b) => b.id === a.id) === i)
      .map((a) => ({ id: a.id, etiqueta: a.etiqueta?.trim() || "Aplicar", estado: a.estado ?? "open" })),
  };
}
