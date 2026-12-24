import type { NotifChannel, NotifEventDef } from "./types.js";

/**
 * CATÁLOGO DE EVENTOS — registro único. Para agregar un evento nuevo, añade una
 * entrada aquí: el despachador y los canales no cambian. `link` y las plantillas
 * usan variables {var} que se rellenan con los datos del evento.
 */
export const NOTIF_EVENTS: NotifEventDef[] = [
  {
    key: "conversation.assigned",
    title: "Conversación asignada",
    body: "{contactName} — te asignaron esta conversación.",
    audience: ["assigned_user"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "web_push"],
    link: "/inbox?c={conversationId}",
  },
  {
    key: "conversation.unanswered",
    title: "Conversación sin responder",
    body: "{contactName} lleva {minutes} min esperando respuesta.",
    // §8.5: el monitor busca conversaciones SIN asignar → sin assigned_user ni team la alerta no
    // llegaba a nadie. Se agregan los admins del tenant para que alguien la vea.
    audience: ["assigned_user", "team", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "whatsapp"],
    defaultChannels: ["in_app", "web_push"],
    // Conversia: los mismos de siempre, escritos aparte para que quede DICHO que se revisó. Este
    // evento no admite correo en `channels`; en Conversia el panel ahora sí tiene su campana.
    defaultChannelsPorMarca: { conversia: ["in_app", "web_push"] },
    link: "/inbox?c={conversationId}",
  },
  {
    key: "ai.escalation",
    title: "La IA escaló a un humano",
    body: "{contactName}: {reason}",
    audience: ["assigned_user", "team", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "web_push"],
    // A5 — en Conversia también por CORREO: el push es un paso opcional del montaje y un cliente
    // que quedó esperando a una persona no puede depender de que el dueño lo haya activado.
    defaultChannelsPorMarca: { conversia: ["in_app", "web_push", "email"] },
    link: "/inbox?c={conversationId}",
  },
  {
    key: "lead.created",
    title: "Nuevo lead",
    body: "{contactName} llegó desde {source}. Respóndele antes de que se enfríe.",
    audience: ["tenant_admins", "owner"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "web_push"],
    link: "/contacts",
  },
  {
    // Mensaje entrante en conversación atendida por un HUMANO (IA apagada):
    // nadie va a responder automáticamente, así que se avisa por mensaje.
    key: "message.received_human",
    title: "Nuevo mensaje de {contactName}",
    body: "{excerpt}",
    audience: ["assigned_user", "team"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "web_push"],
    link: "/inbox?c={conversationId}",
  },
  {
    // Mensaje entrante que ATIENDE LA IA (aiEnabled=true). Útil al SETEAR la IA para ver cómo
    // responde. OPT-IN: apagado por defecto (defaultChannels vacío) para no saturar — se enciende
    // desde Ajustes → Notificaciones. Va a admins/owner (quien monitorea el arranque).
    key: "message.received_ai",
    title: "Mensaje atendido por la IA",
    body: "{contactName}: {excerpt}",
    audience: ["tenant_admins", "owner"],
    urgency: "info",
    channels: ["in_app", "web_push"],
    defaultChannels: [],
    link: "/inbox?c={conversationId}",
  },
  {
    key: "comment.mention",
    title: "Te mencionaron",
    body: "{authorName} te mencionó: {excerpt}",
    audience: ["assigned_user"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "web_push"],
    link: "/inbox?c={conversationId}",
  },
  {
    key: "appointment.created",
    title: "Nueva cita agendada",
    body: "{contactName} agendó para el {when}.",
    audience: ["tenant_admins", "assigned_user"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app"],
    link: "/inbox?c={conversationId}",
  },
  {
    key: "appointment.cancelled",
    title: "Cita cancelada",
    body: "{contactName} canceló su cita del {when}.",
    audience: ["tenant_admins", "assigned_user"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app"],
    link: "/inbox?c={conversationId}",
  },
  {
    key: "appointment.rescheduled",
    title: "Cita reprogramada",
    body: "{contactName} movió su cita a {when}.",
    audience: ["tenant_admins", "assigned_user"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app"],
    link: "/inbox?c={conversationId}",
  },
  {
    // Prelanzamiento 12-dic-2026: el token de Meta CRM venció o fue revocado. Sin este aviso, cada
    // respuesta del bot en Instagram/Messenger fallaba mensaje a mensaje y nadie se enteraba.
    key: "meta.disconnected",
    title: "Instagram y Messenger se desconectaron",
    body: "Vuelve a conectarlos desde Canales para que tu asistente siga respondiendo.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/channels",
  },
  {
    key: "meta.expiring",
    title: "Tu conexión con Meta vence pronto",
    body: "Tu conexión con Meta vence el {fecha}: reconéctala desde Canales para que tu asistente siga respondiendo en Instagram y Messenger.",
    audience: ["owner", "tenant_admins"],
    urgency: "info",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/channels",
  },
  {
    key: "integration.error",
    title: "Integración con problema",
    body: "{provider}: {message}",
    audience: ["tenant_admins"],
    urgency: "info",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/integrations",
  },
  {
    key: "workflow.failed",
    title: "Un flujo de trabajo falló",
    body: "«{workflowName}» se detuvo por un error: {error}",
    audience: ["tenant_admins", "owner"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/workflows/{workflowId}",
  },
  {
    key: "data.job_done",
    title: "Tarea de datos terminada",
    body: "{jobName} finalizó ({rows} registros).",
    audience: ["assigned_user"],
    urgency: "info",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app"],
    link: "/settings/export",
  },
  {
    key: "billing.payment_failed",
    title: "Pago rechazado",
    body: "No pudimos cobrar tu plan. Revisa tu medio de pago.",
    audience: ["owner"],
    urgency: "critical",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    lockedChannels: ["in_app", "email"], // facturación al dueño: no se apaga
    link: "/billing",
  },
  {
    key: "billing.grace",
    title: "Período de gracia",
    body: "Tu plan está en período de gracia hasta el {until}.",
    audience: ["owner"],
    urgency: "critical",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    lockedChannels: ["in_app", "email"],
    link: "/billing",
  },
  {
    key: "billing.suspended",
    title: "Cuenta suspendida",
    body: "Tu cuenta quedó suspendida por falta de pago.",
    audience: ["owner"],
    urgency: "critical",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    lockedChannels: ["in_app", "email"],
    link: "/billing",
  },
  {
    key: "wallet.low",
    title: "Tu bolsa de mensajes está por agotarse",
    body: "Te quedan {balance} mensajes de plantilla ({pct}% del plan). Compra un paquete para no dejar de avisarle a tus clientes.",
    audience: ["owner", "tenant_admins"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/settings/plan",
  },
  {
    key: "wallet.empty",
    title: "Se agotó tu bolsa de mensajes",
    body: "Tu bolsa de mensajes de plantilla llegó a 0. Compra un paquete o sube de plan para reanudar los envíos. Las respuestas dentro de las 24 h no usan esta bolsa: descuentan de tu cupo mensual de conversaciones.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "email"],
    lockedChannels: ["in_app"], // el aviso de bolsa vacía no se apaga
    link: "/settings/plan",
  },
  {
    // Aviso único a clientes por el cambio de cobro de Meta (E5). hidden: no aparece en
    // la matriz de preferencias. Se dispara UNA vez por org con scripts/send-oct2026-notice.mjs.
    key: "announcement.oct2026",
    title: "Cambio de WhatsApp desde el 1 de octubre",
    body: "WhatsApp cobra las respuestas dentro de 24 h desde el 1 de octubre. Tu plan ya incluye un cupo mensual de conversaciones y avisos al 80 %. Revisa los detalles en Plan y facturación.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    hidden: true,
    link: "/billing",
  },
  {
    key: "conversations.low",
    title: "Tu cupo de conversaciones va en alza",
    body: "Tu cupo de conversaciones va en {pct}% ({used} de {included}). Te avisaremos al llegar al 100%.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/billing",
  },
  {
    key: "conversations.limit",
    title: "Alcanzaste el 100% de tu cupo de conversaciones",
    body: "Alcanzaste el 100% de tu cupo de conversaciones ({included}). Sigues atendiendo sin cortes: te contactaremos para ajustar tu plan.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/billing",
  },
  {
    // V2-1 — crédito-conversación: aviso al 75% y 90% de las conversaciones del plan.
    key: "credits.low",
    title: "Te quedan pocas conversaciones",
    // §4d — `{queHacer}` dice qué va a pasar según cómo esté su cobro (recarga automática
    // activa, tarjeta que no sirve para cargos recurrentes, sin tarjeta…). Sin eso, el
    // porcentaje solo le dice que algo se está acabando, no qué hacer ni si ya está cubierto.
    body: "Llevas {used} de {included} conversaciones de tu plan ({pct}%). {queHacer}",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "whatsapp"],
    // A5 — en Conversia, además push y CORREO: quedarse sin saldo apaga el bot, y hasta ahora a
    // un dueño de Conversia este aviso le llegaba solo si tenía el push activado.
    defaultChannelsPorMarca: { conversia: ["in_app", "web_push", "email", "whatsapp"] },
    link: "/facturacion",
  },
  {
    // V2-1 — entraste en GRACIA (saldo 0): el bot sigue atendiendo hasta 20 conversaciones.
    key: "credits.grace",
    title: "Tu bolsa de conversaciones llegó a 0",
    body: "Se acabaron tus conversaciones. Tu asistente sigue atendiendo {grace} conversaciones de cortesía. {queHacer}",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "whatsapp"],
    defaultChannelsPorMarca: { conversia: ["in_app", "web_push", "email", "whatsapp"] },
    link: "/facturacion",
  },
  {
    /**
     * EL CUPO DEL PLAN VENCE A LOS 30 DÍAS (decisión del dueño, 30-nov-2026): lo que no se usa
     * NO se acumula para el mes siguiente. Antes rodaba dos meses.
     *
     * Este aviso existe porque la regla, sin él, es una resta invisible: el cliente ve su saldo
     * caer sin haber consumido nada y escribe «me desaparecieron los créditos». Avisar antes
     * convierte una sorpresa en una decisión — usarlos, o no recargar todavía.
     *
     * No es `critical` a propósito: no está pasando nada malo, es información a tiempo. Un
     * aviso de urgencia alta cada mes enseña a ignorar los avisos de urgencia alta.
     */
    /**
     * v3 (30-nov-2026) — SE RENUEVA EN DIEZ DÍAS Y SE VA A COBRAR.
     *
     * El cliente paga por adelantado 30, 60 o 90 días con la renovación automática activada.
     * Un cargo de $74.990 que aparece en la tarjeta tres meses después, sin que nadie lo
     * anunciara, es un cargo que el cliente desconoce: lo reclama al banco, y un contracargo
     * cuesta más que el cobro. Diez días alcanzan para cambiar de plan o desactivar la
     * renovación sin apuro.
     *
     * El MONTO viene preformateado (`{monto}`) y no como número: el importe depende de la
     * moneda de la cuenta y del precio sellado del grandfathering, y un `{amountClp}` nulo en
     * una cuenta en dólares sale LITERAL en la pantalla del cliente.
     *
     * `link: "/facturacion"` a propósito: `linkParaMarca` lo traduce a `/cobros` en Conversia
     * y lo deja igual en TuBot. Escribir `/cobros` acá rompería el enlace para TuBot.
     */
    /**
     * v3 (30-nov-2026) — CAMBIA EL PRECIO DE TU PLAN DESDE LA PRÓXIMA RENOVACIÓN.
     *
     * Lo manda `planes-v3-migrar.mjs` a los clientes que estaban en el Base de $24.990/300 al
     * pasar al catálogo v3. Nunca se cobra el precio nuevo sin que este aviso haya salido con
     * al menos diez días de antelación: subirle el precio a alguien sin avisarle es la forma
     * más rápida de que se vaya y además pida un contracargo.
     *
     * Dice lo que RECIBE a cambio (400 créditos en vez de 300) y la alternativa más barata por
     * crédito (el trimestral), porque un aviso que solo dice «sube» no deja nada que hacer.
     * Los montos vienen preformateados: dependen del catálogo y de la moneda de la cuenta.
     *
     * La alternativa es UN SOLO hueco (`{alternativa}`) con la frase entera ya armada, o vacío.
     * Repartida en cuatro huecos, el día que no haya un plan destacado que ofrecer `render()`
     * los reemplaza por cadena vacía y el cliente lee «puedes pasarte al  por : son  créditos
     * para  días». No sale el nombre del hueco —eso sería más fácil de notar—, sale una frase
     * con agujeros, que parece un error del sistema.
     */
    key: "plan.price_change",
    title: "Tu plan cambia de precio en la próxima renovación",
    body:
      "Desde el {fecha}, tu {plan} pasa a {montoNuevo} e incluye {creditos} créditos (antes {montoViejo}). " +
      "{alternativa}Puedes cambiar de plan o cancelar antes de esa fecha.",
    audience: ["owner", "tenant_admins"],
    // Solo hay `critical` e `info`. `critical` no es «importante»: es lo único que entra en la
    // escalera de WhatsApp, y esa exige una conversación abierta (`job.conversationId`), que un
    // cambio de precio no tiene. Así que acá no haría nada y la etiqueta honesta es `info`; lo
    // que asegura que llegue son los canales por defecto (panel + correo).
    urgency: "info",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    link: "/facturacion",
  },
  {
    /**
     * E3.f — ALGUIEN DEL EQUIPO PIDE UNA AUTORIZACIÓN DESDE CONVI.
     *
     * Existe porque antes Convi contestaba «no puedo, pídeselo al dueño» y ahí terminaba todo: el
     * operador no tenía forma de pedirlo y el dueño no se enteraba de que alguien lo necesitaba.
     * La tarea quedaba muerta sin que nadie lo supiera.
     *
     * `info` y no `critical`: `critical` es lo único que entra en la escalera de WhatsApp, y esa
     * exige una conversación abierta (`job.conversationId`) que una autorización no tiene — ahí
     * no haría nada. Lo que asegura que llegue son los canales por defecto: panel y correo.
     */
    key: "convi.authorization_request",
    title: "{quien} te pide autorización",
    body: "{quien} necesita tu autorización para {accion}. {motivo}",
    audience: ["owner", "tenant_admins"],
    urgency: "info",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    // `/settings/users`, que `linkParaMarca` traduce a `/ajustes` en Conversia. Una ruta que no
    // está en ese mapa cae a `/inicio`, y el dueño llega al panel sin saber qué tenía que mirar.
    link: "/settings/users",
  },
  {
    /**
     * A2 — EL EQUIPO RESPONDIÓ TU CASO. La respuesta se agrega a la conversación del dueño con
     * Convi; este aviso es para que se entere sin tener que abrir el chat a ver si llegó algo.
     *
     * Sin `email` en los canales a propósito: el correo lo manda el api directo, con el remitente
     * de la marca, en el mismo momento (`respuesta-del-equipo.ts`). Por acá saldría dos veces.
     * El panel va BLOQUEADO: si el dueño apaga esto, deja de enterarse de la respuesta a algo que
     * él mismo pidió. `info` y no `critical`: la escalera de WhatsApp exige una conversación de
     * cliente abierta, que un caso de soporte no tiene.
     *
     * `/inicio?convi=1` abre el panel con Convi desplegado (y por eso con la respuesta a la vista).
     */
    key: "support.reply",
    title: "El equipo respondió tu caso {code}",
    body: "{excerpt}",
    audience: ["owner"],
    urgency: "info",
    channels: ["in_app", "web_push"],
    defaultChannels: ["in_app", "web_push"],
    lockedChannels: ["in_app"],
    link: "/inicio?convi=1",
  },
  {
    // L1 — Convi toma la iniciativa: el paso que falta, la lectura de las primeras conversaciones, la
    // corrección de una respuesta mala, el resumen del lunes. El mensaje completo (con sus botones) queda
    // en el hilo de Convi; esto es el aviso que lleva hasta ahí. Correo siempre (lo pidió el dueño).
    key: "convi.propuesta",
    title: "Convi: {titulo}",
    body: "{texto}",
    audience: ["owner"],
    urgency: "info",
    channels: ["in_app", "web_push", "email"],
    defaultChannels: ["in_app", "web_push", "email"],
    lockedChannels: ["in_app"],
    link: "/inicio?convi=1",
  },
  {
    key: "subscription.renewal_soon",
    title: "Tu plan se renueva pronto",
    body:
      "Tu {plan} se renueva el {fecha}, en {dias} día(s), y cobraremos {monto} a tu medio de pago. " +
      "Si quieres cambiar de plan o desactivar la renovación, puedes hacerlo antes de esa fecha.",
    audience: ["owner", "tenant_admins"],
    // `info`, no `critical`: no está pasando nada malo, es información a tiempo.
    urgency: "info",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    link: "/facturacion",
  },
  {
    key: "credits.expiring",
    title: "Tus créditos del plan vencen pronto",
    // Sin `{queHacer}`: ese hueco lo rellena el camino del cobro con el estado de la tarjeta, y
    // este aviso no lo mira. `render()` reemplaza un hueco sin valor por cadena vacía, así que
    // no sale el nombre del hueco: sale la frase con un agujero, que se lee como un error.
    body: "Te quedan {credits} créditos del plan y vencen en {dias} día(s), el {fecha}. Lo que no uses no se acumula para el mes siguiente.",
    audience: ["owner", "tenant_admins"],
    urgency: "info",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app"],
    link: "/facturacion",
  },
  {
    // CRE 2 (§6) — se cobró la recarga automática. El cliente tiene que enterarse de CADA
    // cobro a su tarjeta: es plata suya saliendo sin que él apriete nada.
    key: "credits.auto_recharge",
    title: "Recargamos tus Créditos IA",
    body:
      "Tu saldo se estaba agotando, así que cobramos ${amountClp} a tu tarjeta y sumamos {credits} Créditos IA. " +
      "Tu asistente sigue atendiendo sin cortes. Puedes desactivar la recarga automática cuando quieras en Cobros.",
    audience: ["owner", "tenant_admins"],
    urgency: "info",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/cobros",
  },
  {
    // La tarjeta falló: aviso INMEDIATO. Al bot le queda la gracia, que existe para esto.
    key: "credits.auto_recharge_failed",
    title: "No pudimos recargar tus Créditos IA",
    body:
      "Intentamos cobrar la recarga automática y tu tarjeta no la aceptó. Tu asistente sigue atendiendo con el saldo de " +
      "cortesía, pero conviene revisar el medio de pago o recargar a mano para no quedarte sin atención automática.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    link: "/cobros",
  },
  {
    // §4 — LA TARJETA NO SIRVE PARA COBROS AUTOMÁTICOS. Es otro aviso que el de "tu tarjeta
    // rechazó el cobro", y la diferencia importa: acá no hay nada que revisar en el cupo, hay
    // que cambiar de tarjeta o pagar con el link. Mandarle el aviso de rechazo lo haría
    // mirar donde no está el problema, y mientras tanto el bot se le corta.
    //
    // Las tarjetas de débito y prepago chilenas (Redcompra incluida) no permiten cargos
    // recurrentes: el cobro queda "pendiente" en la pasarela para siempre. Al registrar no se
    // puede distinguir, así que esto se descubre con el primer cobro.
    key: "credits.tarjeta_no_apta",
    title: "Tu tarjeta no permite cobros automáticos",
    body:
      "Intentamos recargar tus Créditos IA y el cobro quedó sin procesar: tu tarjeta parece ser de débito o prepago, y " +
      "esas no permiten cargos automáticos. Tu asistente sigue atendiendo con el saldo de cortesía. Para que la recarga " +
      "funcione sola, registra una tarjeta de CRÉDITO en Cobros; si prefieres, paga esta recarga con el link y listo.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    link: "/cobros",
  },
  {
    /**
     * Tope mensual alcanzado: no se cobra más. Se avisa una vez por mes.
     *
     * v3 — dice que el bot SIGUE ATENDIENDO con la gracia. Lo primero que piensa un cliente al
     * leer «no cobramos más» es que se le apagó el bot, y el tope por defecto bajó de 10
     * recargas a 2, así que este aviso va a llegarle a mucha más gente que antes. La regla del
     * encargo es explícita: aviso, gracia, y nunca un corte silencioso.
     *
     * `{gracia}` lo manda el worker desde la política de créditos, no escrito acá: el dueño
     * puede cambiar la gracia desde el Super Admin sin desplegar, y un número a mano en este
     * texto quedaría prometiendo otra cosa.
     */
    key: "credits.auto_recharge_cap",
    title: "Alcanzaste tu tope de recarga automática",
    body:
      "Tu recarga automática llegó al tope mensual que fijaste (${monthlyCapClp}), así que no cobramos más. " +
      "Mientras tanto tu asistente sigue atendiendo con {gracia} créditos de cortesía. " +
      "Si necesitas seguir, puedes subir el tope o recargar a mano en Cobros.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/cobros",
  },
  {
    // CRE 1 (§4) — el equipo propone un modelo de IA más potente para un asistente. El
    // cliente tiene que aceptarlo porque le cambia cuánto le rinde el saldo.
    key: "ai.model_change_pending",
    title: "Te propusimos un modelo de IA más potente",
    body:
      "Para {agentName} proponemos un modelo más potente: cada respuesta consumiría {creditsPerReply} créditos. " +
      "Con tu saldo actual te alcanzaría para ~{conversationsAfter} conversaciones en vez de ~{conversationsBefore}. " +
      "Revísalo y acéptalo si te acomoda; mientras no lo aceptes, nada cambia.",
    audience: ["owner", "tenant_admins"],
    urgency: "info",
    channels: ["in_app", "email"],
    defaultChannels: ["in_app", "email"],
    link: "/ajustes",
  },
  {
    /**
     * L4 (19-dic-2026) — EL TOPE DIARIO DE IA AVISA ANTES DE CORTAR. Al 80 %, una vez por día del
     * tenant. Reemplaza a `ai.token_cap`, que estaba en el catálogo pero nadie lo mandaba: el corte
     * llegaba sin aviso. En Conversia también por correo: el push es opcional en el montaje.
     */
    key: "ai.budget_warning",
    title: "Tu asistente va en el {pct} % de su tope diario de IA",
    body: "Hoy lleva {usados} de {tope} tokens. Al llegar al 100 % deja de responder con IA hasta la medianoche: tus clientes reciben un «te escribimos en breve» y las conversaciones pasan a tu equipo.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    defaultChannelsPorMarca: { conversia: ["in_app", "web_push", "email"] },
    link: "/settings/ia",
  },
  {
    // L4 — al 100 %, una vez por día del tenant. El enlace va a la bandeja: hay clientes esperando.
    key: "ai.budget_reached",
    title: "Tu asistente llegó a su tope diario de IA",
    body: "Usó {usados} de {tope} tokens hoy. Hasta la medianoche, tus clientes reciben «estamos con alta demanda, te escribimos en breve» y las conversaciones quedan para tu equipo. Respóndelas desde la bandeja.",
    audience: ["owner", "tenant_admins"],
    urgency: "critical",
    channels: ["in_app", "web_push", "email", "whatsapp"],
    defaultChannels: ["in_app", "email"],
    defaultChannelsPorMarca: { conversia: ["in_app", "web_push", "email"] },
    link: "/inbox",
  },
  {
    // Notificación de PRUEBA (botón "Enviar prueba" en Ajustes → Notificaciones). El test la
    // manda solo a uno mismo (userIds override). hidden: no aparece en la matriz de preferencias.
    key: "system.test",
    title: "Notificación de prueba",
    body: "Si ves esto, las notificaciones funcionan ✔",
    audience: ["assigned_user"],
    urgency: "info",
    channels: ["in_app", "web_push"],
    defaultChannels: ["in_app", "web_push"],
    link: "/settings/notifications",
    hidden: true,
  },
];

const BY_KEY = new Map(NOTIF_EVENTS.map((e) => [e.key, e]));

export function getEvent(key: string): NotifEventDef | undefined {
  return BY_KEY.get(key);
}

export function listEvents(): NotifEventDef[] {
  return NOTIF_EVENTS;
}

/** Eventos elegibles para la escalera de WhatsApp (solo críticos). */
export function isCritical(key: string): boolean {
  return BY_KEY.get(key)?.urgency === "critical";
}

/** Rellena una plantilla "{var}" con los datos del evento. */
export function render(tpl: string, data: Record<string, unknown>): string {
  return tpl.replace(/\{(\w+)\}/g, (_, k) => {
    const v = data[k];
    return v === undefined || v === null ? "" : String(v);
  });
}

export const ALL_CHANNELS: NotifChannel[] = ["in_app", "web_push", "email", "native_push", "whatsapp"];
