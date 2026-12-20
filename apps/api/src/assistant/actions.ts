import { z } from "zod";
import type { AssistantAction } from "@conversia/types";

/**
 * COP ETAPA 1 — PROTOCOLO DE ACCIONES del copiloto, validado EN EL SERVIDOR.
 *
 * El copiloto dejó de ser un chat que explica para pasar a uno que acompaña: navega,
 * resalta y entrega botones. Eso significa que lo que decide el modelo termina moviendo
 * la pantalla del dueño, así que nada sale de aquí sin pasar por una lista blanca:
 *
 *  - `navigate` solo a rutas que EXISTEN en conversia-web. El hallazgo 4 de la auditoría
 *    fue exactamente esto al revés (CTAs a rutas de TuBot → 404 para el cliente guiado);
 *    `actions-routes.spec.ts` recorre el árbol real de páginas y falla si una ruta de esta
 *    lista no existe.
 *  - `highlight` solo a elementos marcados con `data-copilot="<id>"`. Los ids son CONTRATO:
 *    el mismo spec falla si uno de esta lista no está en el código de la web.
 *  - `button` es la única vía para PAGAR y para CONECTAR WHATSAPP. No es una preferencia de
 *    diseño: el navegador bloquea el popup de Meta si no nace de un clic del usuario, y
 *    cobrarle a alguien sin que toque el botón no se hace.
 *
 * Las acciones las produce el servidor a partir de lo que hizo cada herramienta (ver
 * `setup-tools.ts`), NO el texto libre del modelo: el modelo elige la herramienta, el
 * servidor decide qué acción corresponde. Así una respuesta alucinada no puede inventar
 * un botón de pago ni mandar al cliente a una pantalla que no existe.
 */

/** Rutas de conversia-web a las que el copiloto puede navegar o apuntar un botón interno. */
export const NAVIGATE_ALLOWED = [
  "/inicio",
  "/ajustes",
  "/agenda",
  "/agenda/configurar",
  "/canales",
  "/cobros",
  "/conversaciones",
  "/clientes",
  "/mini-sitio",
  // E3.g — `/caja`. Faltaba, así que Convi no podía llevar a nadie a la pantalla de la plata del
  // día: tenía que describirla con palabras. La ruta existe (`RUTAS_CONVERSIA` la lista) y el
  // spec de rutas comprueba que cada entrada de acá esté de verdad en el árbol de páginas.
  "/caja",
  // Cobrar a los clientes del negocio con link de pago (Flow/Getnet del dueño). Es una pestaña
  // de Caja y NO de Cobros: «Cobros» es lo que Conversia le cobra al dueño.
  "/caja/cobrar",
  "/crear",
] as const;

/**
 * Elementos que el copiloto puede resaltar. Van marcados con `data-copilot="<id>"` en
 * conversia-web; el spec de rutas comprueba que cada uno exista de verdad en el código.
 */
export const COPILOT_TARGETS = [
  "negocio-datos", // tarjeta "Tu negocio" en /ajustes
  "negocio-horario", // horario de atención en /ajustes
  "servicios", // servicios con precio y duración en /agenda/configurar
  "profesionales", // equipo y recursos con su horario en /agenda/configurar
  "reglas-reserva", // bloque entre horas y anticipación en /agenda/configurar
  "conectar-whatsapp", // camino de conexión en /canales
  // Las otras redes de /canales. Antes Convi sabía CONTAR que existían (`estadoCanales`)
  // pero no podía señalarlas: decía «se conecta desde Canales» y el dueño quedaba
  // buscando el botón en una pantalla con cuatro tarjetas.
  "conectar-instagram", // tarjeta de Instagram en /canales
  "conectar-messenger", // tarjeta de Messenger en /canales
  "conectar-tiktok", // tarjeta de TikTok en /canales (hoy: medición de anuncios, no DM)
  "plan", // activar plan / cargar tarjeta en /cobros
  "comprar-creditos", // packs en /cobros
  // §5 — el copiloto tiene que poder señalar las dos piezas del cobro automático, que es
  // lo que decide si al cliente se le pausa el asistente o no. Antes solo podía apuntar a
  // "plan", y "activa tu plan" no dice nada sobre la tarjeta ni sobre la recarga.
  "cobros-metodo-pago", // registrar/cambiar la tarjeta en /cobros
  "cobros-recarga-automatica", // interruptor, pack, umbral y tope en /cobros
  "cobrar-clientes", // proveedor, llaves e interruptor del cobro por link en /caja/cobrar
] as const;

export type CopilotTarget = (typeof COPILOT_TARGETS)[number];

/** Tope de acciones por turno: más que esto no es acompañar, es marear. */
export const MAX_ACTIONS_PER_TURN = 4;

const navigateSchema = z.object({ type: z.literal("navigate"), to: z.enum(NAVIGATE_ALLOWED) });
const highlightSchema = z.object({
  type: z.literal("highlight"),
  target: z.enum(COPILOT_TARGETS),
  text: z.string().trim().min(1).max(160),
});
const buttonSchema = z.object({
  type: z.literal("button"),
  label: z.string().trim().min(1).max(40),
  kind: z.enum(["whatsapp", "whatsapp_test", "pago", "interno", "externo"]),
  payload: z.string().trim().max(300).optional(),
});
/**
 * E2.d — CONFIRMAR en el chat lo que cuesta dinero o borra datos.
 *
 * Solo viajan el `id` y el TEXTO que el dueño va a leer. Los argumentos de la tool quedan en
 * el servidor (`confirmaciones.ts`): si viajaran, cualquiera podría cambiar «1.000 créditos,
 * tope $30.000» por otra cosa entre que se muestra y se confirma. Lo que se ejecuta es
 * exactamente lo que se leyó.
 */
const confirmSchema = z.object({
  type: z.literal("confirm"),
  id: z.string().min(8).max(64),
  texto: z.string().trim().min(5).max(400),
});
const refreshSchema = z.object({ type: z.literal("checklist_refresh") });
const celebrateSchema = z.object({ type: z.literal("celebrate"), step: z.string().trim().min(1).max(40) });
/**
 * La TARJETA del caso de soporte. Existe para que el código del ticket llegue a la pantalla
 * aunque el modelo no lo repita, o aunque la ronda que tenía que contarlo falle: antes el código
 * viajaba SOLO al modelo, y si la llamada siguiente se caía el dueño se quedaba sin él.
 *
 * Ojo con esta lista: un tipo que no esté acá se DESCARTA EN SILENCIO. Agregar la acción en
 * quien la produce y olvidarla acá deja la tarjeta fuera sin un solo error en ningún lado.
 */
const ticketSchema = z.object({
  type: z.literal("ticket"),
  codigo: z.string().regex(/^CV-\d{4,12}$/),
  estado: z.enum(["abierto", "respondido"]),
  titulo: z.string().trim().min(1).max(120).optional(),
});

/**
 * L1 — la propuesta de Convi (Aplicar / Después / No me interesa). Solo el id: la acción está guardada
 * en el servidor (`convi_nudges`), igual que una confirmación.
 */
const propuestaSchema = z.object({
  type: z.literal("propuesta"),
  id: z.string().min(8).max(64),
  etiqueta: z.string().trim().min(1).max(40).optional(),
  estado: z.enum(["open", "applied", "later", "dismissed", "expired", "informed"]).optional(),
});

export const assistantActionSchema = z.discriminatedUnion("type", [
  navigateSchema,
  highlightSchema,
  buttonSchema,
  confirmSchema,
  refreshSchema,
  celebrateSchema,
  ticketSchema,
  propuestaSchema,
]);

/** Clave de identidad de una acción (para no repetir la misma dos veces en un turno). */
function actionKey(a: AssistantAction): string {
  switch (a.type) {
    case "confirm":
      return `confirm:${a.id}`;
    case "navigate":
      return `navigate:${a.to}`;
    case "highlight":
      return `highlight:${a.target}`;
    case "button":
      return `button:${a.kind}:${a.payload ?? ""}`;
    case "celebrate":
      return `celebrate:${a.step}`;
    case "ticket":
      return `ticket:${a.codigo}`;
    case "propuesta":
      return `propuesta:${a.id}`;
    default:
      return a.type;
  }
}

/** Orden en que la UI las ejecuta: primero mover la pantalla, después señalar y ofrecer. */
const ORDER: Record<AssistantAction["type"], number> = {
  navigate: 0,
  highlight: 1,
  celebrate: 2,
  button: 3,
  // La confirmación va DESPUÉS de los botones: es lo último que se le pide al dueño y tiene
  // que quedar al pie del mensaje, no entremedio.
  confirm: 4,
  ticket: 5,
  propuesta: 6,
  checklist_refresh: 7,
};

/**
 * Lo que NO entra en el tope por turno. El tope existe para no marear con movimientos de
 * pantalla y botones; una confirmación o la tarjeta de un caso son otra cosa: son la respuesta.
 *
 * Antes la confirmación iba ÚLTIMA en el orden y el corte era un `slice(0, 4)`: con cuatro
 * acciones antes que ella, el dueño leía «¿confirmas?» en el texto y no tenía con qué
 * confirmar. Igual con el código de un ticket.
 */
const FUERA_DEL_TOPE = new Set<AssistantAction["type"]>(["confirm", "ticket", "propuesta"]);
/** Pero tampoco sin techo: tres confirmaciones en un turno ya es pedirle firmas a ciegas. */
export const MAX_CONFIRMACIONES_POR_TURNO = 3;

/**
 * Deja pasar solo lo válido: descarta lo que no cumple el esquema (incluida una ruta o un
 * `data-copilot` fuera de la lista blanca), quita repetidas, deja UNA sola navegación —la
 * primera— y corta en `MAX_ACTIONS_PER_TURN`. Pura y testeable: la UI confía en que lo que
 * recibe ya está limpio, así que el filtro vive aquí y no allá.
 *
 * Un `payload` de botón `interno` también tiene que ser una ruta de la lista blanca: si no,
 * el botón navegaría a donde el modelo quiera, que es justo lo que `navigate` no permite.
 */
export function sanitizeActions(raw: unknown): AssistantAction[] {
  if (!Array.isArray(raw)) return [];
  const out: AssistantAction[] = [];
  const seen = new Set<string>();
  let navigated = false;
  for (const candidate of raw) {
    const parsed = assistantActionSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const action = parsed.data as AssistantAction;
    if (action.type === "navigate") {
      if (navigated) continue;
      navigated = true;
    }
    if (action.type === "button" && action.kind === "interno") {
      const to = (action.payload ?? "").split("?")[0];
      if (!(NAVIGATE_ALLOWED as readonly string[]).includes(to)) continue;
    }
    if (action.type === "button" && action.kind === "externo") {
      // Un enlace externo del copiloto solo puede ser https (nunca javascript:, data: ni http).
      if (!/^https:\/\//i.test(action.payload ?? "")) continue;
    }
    const key = actionKey(action);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(action);
  }
  const ordenadas = out.sort((a, b) => ORDER[a.type] - ORDER[b.type]);
  const conTope = ordenadas.filter((a) => !FUERA_DEL_TOPE.has(a.type)).slice(0, MAX_ACTIONS_PER_TURN);
  const confirmaciones = ordenadas.filter((a) => a.type === "confirm").slice(0, MAX_CONFIRMACIONES_POR_TURNO);
  const tickets = ordenadas.filter((a) => a.type === "ticket");
  // L1 — la propuesta de Convi tampoco entra en el tope (es la respuesta, no un movimiento de pantalla),
  // y tiene que agregarse ACÁ: lo que está en FUERA_DEL_TOPE y no se suma aquí desaparece sin ruido.
  const propuestas = ordenadas.filter((a) => a.type === "propuesta").slice(0, MAX_CONFIRMACIONES_POR_TURNO);
  return [...conTope, ...confirmaciones, ...tickets, ...propuestas].sort((a, b) => ORDER[a.type] - ORDER[b.type]);
}

/** ¿Esta ruta es una pantalla a la que el copiloto puede mandar? */
export function isNavigable(to: string): boolean {
  return (NAVIGATE_ALLOWED as readonly string[]).includes(to.split("?")[0]);
}
