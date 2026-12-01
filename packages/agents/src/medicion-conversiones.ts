/**
 * QUÉ CONVERSIONES SE LE MANDAN A META CUANDO EL CLIENTE ENCIENDE SU MEDICIÓN.
 *
 * El cliente de Conversia conecta su conjunto de datos y su token en Ajustes › Medición de
 * anuncios (tarjeta `MedicionSettings`). Eso basta para que el transporte sepa A DÓNDE enviar,
 * pero no QUÉ: el envío lo decide una lista de reglas `origen → evento` guardada en
 * `meta_event_mappings.rules`, y `emitPlatformEvent` solo encola si **alguna regla activa
 * coincide con el hecho que acaba de pasar**.
 *
 * Y ahí estaba el agujero. Las reglas por defecto que había (`lead.created`,
 * `lead.status_changed:schedule`) son del mundo CRM —TuBot con formularios de Meta Lead Ads—
 * y en una cuenta de Conversia, donde el cliente llega por WhatsApp, **ninguna de las dos
 * ocurre nunca**; la única que sí ocurre, `appointment.created`, venía APAGADA. Resultado: el
 * cliente pegaba su número y su token, marcaba «Enviar mis conversiones a Meta», la tarjeta le
 * decía «midiendo», el botón de prueba le respondía OK —porque va en modo directo y se saltea
 * las reglas— y **ni una sola conversión real salía de la plataforma**. Medición apagada que se
 * ve encendida: lo peor de los dos mundos, porque nadie la va a ir a buscar.
 *
 * Los dos hechos que de verdad le pasan a un negocio que atiende por WhatsApp:
 *
 *   · `conversation.started` → **Lead**: alguien le escribió por primera vez. Si venía de un
 *     anuncio Click-to-WhatsApp, el mensaje trae el `ctwa_clid` del clic y Meta puede atribuir
 *     la conversión al anuncio. Es el hecho que hace que la campaña aprenda.
 *   · `appointment.created` → **Schedule**: reservó hora. Para una clínica o un taller es LA
 *     conversión, y es la que conviene optimizar en cuanto haya volumen.
 *
 * Se mandan los dos aunque la conversación sea orgánica. No es ruido: un evento sin `ctwa_clid`
 * simplemente no se atribuye a ningún anuncio, y en cambio la alternativa —filtrar nosotros
 * cuáles merecen viajar— le esconde al cliente la mitad de su embudo. Son SUS datos y su
 * conjunto de datos; acá se decide el valor por defecto, no la política.
 */

/** Una regla `origen → evento` tal como vive en `meta_event_mappings.rules`. */
export interface ReglaDeConversion {
  source: string;
  dest: string;
  value?: number | null;
  currency?: string | null;
  active?: boolean;
}

/**
 * Hechos que una cuenta de Conversia (WhatsApp/Instagram/Messenger) genera de verdad.
 *
 * La lista existe para poder responder la pregunta que importa —«¿esta configuración puede
 * enviar algo alguna vez?»— sin tener que adivinar. Un origen que no está acá no es
 * necesariamente inválido (los flujos pueden emitir eventos propios); lo que no es, es
 * suficiente para dar por buena una medición recién encendida.
 */
export const ORIGENES_DE_CONVERSIA = ["conversation.started", "appointment.created"] as const;

/**
 * Las conversiones que se activan solas al encender la medición.
 *
 * El orden es el del embudo (escribió → reservó), que es el que se muestra en la tarjeta.
 */
export const CONVERSIONES_POR_DEFECTO: ReglaDeConversion[] = [
  { source: "conversation.started", dest: "Lead", active: true },
  { source: "appointment.created", dest: "Schedule", active: true },
];

/**
 * ¿Esta lista de reglas puede enviar algo alguna vez en una cuenta de Conversia?
 *
 * Pura y sin red: es la misma pregunta que `emitPlatformEvent` se hace en caliente
 * (`rules.some(r => r.active && r.source === hecho)`), pero hecha contra los hechos que esta
 * plataforma produce en vez de contra uno puntual. Falsa = la medición está encendida y muda.
 */
export function puedeEnviarAlgo(reglas: ReglaDeConversion[] | null | undefined): boolean {
  if (!Array.isArray(reglas)) return false;
  return reglas.some(
    (r) => r?.active === true && (ORIGENES_DE_CONVERSIA as readonly string[]).includes(r?.source),
  );
}

/**
 * Las reglas con las que hay que guardar la medición del cliente.
 *
 * Solo AGREGA, y solo cuando la medición queda encendida y muda. Nunca pisa ni borra una regla
 * del cliente: si él apagó `conversation.started` a propósito —porque le ensucia el conjunto de
 * datos— volver a encendérsela en el próximo guardado sería discutirle su decisión, y además es
 * exactamente el defecto que tiene `PUT /agents/:id/draft` con el config de los agentes. Por eso
 * la pregunta es «¿existe ya una regla para este origen?», con independencia de si está activa.
 *
 *  - `activa: false` → se devuelven las reglas tal cual: una medición apagada no necesita
 *    reglas, y agregarlas igual dejaría al cliente con dos casillas marcadas que no hacen nada.
 *  - ya puede enviar algo → tal cual.
 *  - encendida y muda → se agregan las que falten de `CONVERSIONES_POR_DEFECTO`.
 */
export function reglasAlGuardar(input: {
  reglas: ReglaDeConversion[] | null | undefined;
  activa: boolean;
}): ReglaDeConversion[] {
  const reglas = Array.isArray(input.reglas) ? input.reglas.filter((r) => r && typeof r.source === "string") : [];
  if (!input.activa) return reglas;
  if (puedeEnviarAlgo(reglas)) return reglas;
  const yaEstan = new Set(reglas.map((r) => r.source));
  return [...reglas, ...CONVERSIONES_POR_DEFECTO.filter((r) => !yaEstan.has(r.source))];
}
