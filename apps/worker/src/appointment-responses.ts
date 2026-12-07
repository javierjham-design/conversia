/**
 * AGENDA-2 — respuestas del recordatorio de cita.
 *
 * Cuando el paciente toca "Confirmar" / "Reagendar" en el recordatorio (o lo
 * escribe), el inbound ya lo entrega como texto. Aquí lo interpretamos y hacemos
 * algo REAL sobre la cita, en vez de dejar que el agente improvise:
 *  - Confirmar  → marca la cita CONFIRMED, la confirma en la agenda externa
 *                 (write-back best-effort, p. ej. Cláriva), dispara el trigger
 *                 `appointment_confirmed` y acusa recibo al paciente.
 *  - Reagendar  → deriva a recepción (handoff humano) y acusa recibo.
 *
 * La respuesta se ata a la PRÓXIMA cita del contacto (PENDING/CONFIRMED más
 * cercana): las plantillas de WhatsApp no permiten payload por-envío, así que la
 * correlación es "su cita próxima", que para una clínica es lo esperable.
 */
import { withTenant } from "@conversia/database";
import { ChannelAuthError, markChannelAuthError, resolveChannelAuth } from "./channel-auth";
import { getChannelProvider } from "./channel-providers";
import { dispatchEvent } from "./workflow-runtime";
import { getSchedulingProviderFor } from "./tool-services";
import { recordServiceSend } from "./service-metering";
import { chargeServiceSend } from "./messaging-guard";
import { refundForMessage } from "./wallet";

export type ApptResponse = "confirm" | "reschedule" | "cancel";

/**
 * ¿El texto (o el tap de un botón del recordatorio) es Confirmar, Reagendar o Cancelar?
 * Puro y determinista. Deliberadamente estricto para no capturar frases largas.
 */
export function detectAppointmentResponse(text: string | null | undefined): ApptResponse | null {
  // Sin acentos (NFD + quitar marcas combinantes): "asistiré"/"ahí"/"día" matchean igual
  // vengan con acento compuesto o descompuesto, o sin acento. Evita falsos negativos.
  const t = (text ?? "").trim().toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  if (!t || t.length > 40) return null;
  // "confirmad[oa]s?" cubre confirmado/confirmada/confirmados/confirmadas (el participio, muy común),
  // que antes NO matcheaba (solo confirmo/confirmar/confirmada). También "si asistire/confirmado".
  // Prefijo de saludo opcional (hola/buenas/…) para cazar "hola si confirmo", "buenas, confirmado".
  // Se mantiene el anclaje ^ tras el saludo: evita falsos positivos tipo "no voy a confirmar".
  if (/^(?:(?:hola|buenas|buenos dias|buenas tardes|buen dia)[\s,.!]*)?(si,?\s*(confirmo|confirmad[oa]s?|ire|asistire|voy|asisto)|confirm(o|ar|ad[oa]s?|o mi cita)?|asistire|ahi\s+(estare|estoy|voy|nos vemos)|estare\s+(ahi|manana|presente|sin falta|puntual))\b/.test(t)) return "confirm";
  // CANCELAR = solo cancelación EXPLÍCITA ("cancelar", "anular", "ya no quiero"). OJO: "no puedo/
  // no asistiré/no voy a poder ir" NO es cancelar a secas → es REAGENDAR (el paciente no puede a ESA
  // hora pero probablemente quiere otra). Antes caían a cancelar (o a nada) y el bot no preguntaba
  // para cuándo reagendar (caso Carolina Guala: "no asistiré a la hora de mañana" → el bot se rindió).
  if (/\b(cancel(ar|a|o|ada|en|o mi cita)?|anular|anula(r|me)?|dar de baja|ya no quiero|no quiero (la cita|seguir|ir mas))\b/.test(t) && !/\b(reagend|reprogram|cambiar|otro (dia|horario))/.test(t)) return "cancel";
  // REAGENDAR = reagendar explícito + "no puedo/no asistiré/no voy a poder (ir|asistir|llegar)".
  if (/\b(reagend|reprogram|cambiar( la| de)? (hora|cita|fecha|dia)|mover( la)? (cita|hora|dia)|otro (dia|horario)|no (podre|puedo|voy a|voy a poder|podria) (ir|asistir|llegar)|no asistire|no (ire|voy a ir)|no alcanzo|no voy a poder)/.test(t)) return "reschedule";
  return null;
}

/** Envía un texto de acuse por el canal de la conversación (dentro de la ventana). */
async function sendReplyText(orgId: string, conversationId: string, text: string): Promise<void> {
  const data = await withTenant(orgId, async (tx) => {
    const conv = await tx.conversation.findUnique({ where: { id: conversationId }, include: { contact: true } });
    if (!conv?.contact.phone) return null;
    const msg = await tx.message.create({
      data: { organizationId: orgId, conversationId, direction: "OUTBOUND", type: "TEXT", body: text, authorType: "SYSTEM", status: "PENDING" },
    });
    await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date(), lastMessagePreview: text.slice(0, 120) } });
    return { msgId: msg.id, phone: conv.contact.phone, channelConnectionId: conv.channelConnectionId };
  });
  if (!data) return;
  const auth = await resolveChannelAuth(orgId, { channelConnectionId: data.channelConnectionId });
  // Gate de servicio (E3): el acuse de recordatorio es respuesta en ventana. Si bloquea
  // (tope duro/fusible), el mensaje queda FAILED y no se llama a Graph.
  const svcGate = await chargeServiceSend(orgId, conversationId, { messageId: data.msgId, phoneNumberId: auth.phoneNumberId });
  if (svcGate.blocked) {
    await withTenant(orgId, (tx) => tx.message.update({ where: { id: data.msgId }, data: { status: "FAILED", error: svcGate.userMessage } }));
    return;
  }
  try {
    const sent = await getChannelProvider().send(auth.phoneNumberId, { to: data.phone, type: "text", text }, { accessToken: auth.accessToken });
    await withTenant(orgId, (tx) => tx.message.update({ where: { id: data.msgId }, data: { status: "SENT", externalId: sent.externalId, sentAt: new Date() } }));
    // Medición del mensaje de servicio (E2): el acuse de recordatorio es respuesta en ventana.
    await recordServiceSend(orgId, data.msgId, conversationId, data.phone, auth.phoneNumberId);
  } catch (err) {
    await withTenant(orgId, (tx) => tx.message.update({ where: { id: data.msgId }, data: { status: "FAILED", error: (err as Error).message.slice(0, 500) } }));
    // W-2 (F5-B): devuelve el crédito de servicio si se debitó (idempotente/no-op si no).
    await refundForMessage(orgId, data.msgId).catch(() => undefined);
    if (err instanceof ChannelAuthError) await markChannelAuthError(orgId, auth.channelConnectionId, err.message);
  }
}

async function logAgenda(orgId: string, status: "ok" | "error", message: string): Promise<void> {
  await withTenant(orgId, (tx) =>
    tx.integrationEvent.create({
      data: { organizationId: orgId, provider: "agenda", type: status === "ok" ? "appointment.confirmed" : "appointment.writeback_error", status, message: message.slice(0, 300) },
    }),
  );
}

/** Etiqueta la conversación para clasificarla en la Bandeja (ver fácil las confirmaciones
 *  vs los chats de venta). Best-effort e idempotente. */
async function tagConversation(orgId: string, conversationId: string, name: string): Promise<void> {
  await withTenant(orgId, async (tx) => {
    const tag = await tx.tag.upsert({
      where: { organizationId_name: { organizationId: orgId, name } },
      update: {},
      create: { organizationId: orgId, name },
    });
    await tx.tagAssignment.createMany({
      data: [{ organizationId: orgId, tagId: tag.id, entityType: "conversation", entityId: conversationId }],
      skipDuplicates: true,
    });
  }).catch(() => undefined);
}

/**
 * Procesa una posible respuesta al recordatorio. Devuelve true si la manejó
 * (el inbound entonces omite el turno del agente y el trigger message_received).
 */
export async function handleAppointmentResponse(
  orgId: string,
  conversationId: string,
  contactId: string | null,
  text: string | null | undefined,
): Promise<boolean> {
  const kind = detectAppointmentResponse(text);
  if (!kind || !contactId) return false;

  // Si un HUMANO tomó la conversación (aiEnabled=false), NO auto-confirmar/cancelar/reagendar ni cerrar
  // por debajo de él: el equipo está coordinando a mano y un "sí confirmo"/"lo cancelo" del paciente no
  // debe disparar acciones automáticas ni cerrar la conversación. Dejamos que el humano la maneje.
  const conv = await withTenant(orgId, (tx) =>
    tx.conversation.findUnique({ where: { id: conversationId }, select: { aiEnabled: true } }),
  ).catch(() => null);
  if (conv && conv.aiEnabled === false) return false;

  const now = new Date();
  const appt = await withTenant(orgId, (tx) =>
    tx.appointment.findFirst({
      // RESCHEDULED = cita reagendada (cambió de hora) sigue ACTIVA/confirmable: sin esto,
      // un paciente que reagendó y luego confirma caía al agente genérico ("no tenías hora?").
      where: { contactId, startsAt: { gte: now }, status: { in: ["PENDING", "CONFIRMED", "RESCHEDULED"] } },
      orderBy: { startsAt: "asc" },
    }),
  );
  if (!appt) return false; // sin cita próxima → que siga el flujo normal (agente)

  if (kind === "confirm") {
    if (appt.status !== "CONFIRMED") {
      await withTenant(orgId, (tx) => tx.appointment.update({ where: { id: appt.id }, data: { status: "CONFIRMED" } }));
    }
    // Write-back a la agenda externa (best-effort: no bloquea la confirmación local).
    if (appt.externalId) {
      try {
        const provider = await getSchedulingProviderFor(orgId);
        await provider.confirmAppointment(appt.externalId);
        await logAgenda(orgId, "ok", `Cita ${appt.externalId} confirmada por el paciente (write-back OK)`);
      } catch (err) {
        await logAgenda(orgId, "error", `No se pudo confirmar en la agenda externa: ${(err as Error).message}`);
      }
    }
    // Dispara workflows con trigger "Cita confirmada" (idempotente por contacto+evento).
    await dispatchEvent({
      organizationId: orgId,
      type: "appointment_confirmed",
      conversationId,
      contactId,
      data: { appointmentId: appt.id, externalId: appt.externalId, source: "whatsapp_button" },
      occurredAt: now.toISOString(),
    });
    await sendReplyText(orgId, conversationId, "¡Listo! Tu cita quedó confirmada ✅ Te esperamos.");
    await tagConversation(orgId, conversationId, "Cita confirmada");
    // Confirmada y agradecida: no queda nada pendiente → cierra la conversación
    // (se reabre sola si el paciente vuelve a escribir).
    await withTenant(orgId, (tx) => tx.conversation.update({ where: { id: conversationId }, data: { status: "CLOSED" } })).catch(() => undefined);
    return true;
  }

  // Cancela la cita: BD local (status CANCELLED) + write-back externo si aplica + evento.
  // El cupo de la agenda NATIVA se libera solo (la disponibilidad se recomputa desde las
  // citas ACTIVAS de la BD, así que una cita cancelada deja de ocupar el bloque).
  async function cancelAppt(reason: string): Promise<void> {
    await withTenant(orgId, (tx) => tx.appointment.update({ where: { id: appt!.id }, data: { status: "CANCELLED" } }));
    if (appt!.externalId) {
      try {
        const provider = await getSchedulingProviderFor(orgId);
        // Pasamos el MOTIVO ("patient_reschedule" | "patient_cancel") a la agenda externa.
        // El contrato de cancelación ya lo acepta (POST /appointments/:id/cancel { reason }),
        // pero antes no se enviaba → Cláriva veía la cita "cancelada" sin saber que fue por un
        // reagendamiento pedido por el paciente. Con el motivo, Cláriva puede armar su propia
        // lista nativa de "pendientes de reagendar" (cancelada con reason=patient_reschedule y
        // sin hora futura) sin depender de ninguna API extra de Conversia.
        await provider.cancelAppointment(appt!.externalId, reason);
        await logAgenda(orgId, "ok", `Cita ${appt!.externalId} cancelada por el paciente (${reason}, write-back OK)`);
      } catch (err) {
        await logAgenda(orgId, "error", `No se pudo cancelar en la agenda externa: ${(err as Error).message}`);
      }
    }
    await dispatchEvent({
      organizationId: orgId,
      type: "appointment_cancelled",
      conversationId,
      contactId: contactId!, // garantizado no-null por el guard de arriba (el closure pierde el narrowing)
      data: { appointmentId: appt!.id, externalId: appt!.externalId, reason, source: "whatsapp_button" },
      occurredAt: now.toISOString(),
    });
  }

  if (kind === "cancel") {
    await cancelAppt("patient_cancel");
    await tagConversation(orgId, conversationId, "Cita cancelada");
    await sendReplyText(orgId, conversationId, "Listo, cancelé tu cita ✅. Cuando quieras agendar de nuevo, escríbeme y te muestro horarios 📅.");
    return true;
  }

  // Reagendar (F4): el AGENTE ofrece horarios y agenda el nuevo (tiene las tools de agenda).
  // CLAVE: capturamos profesional + duración de la cita ANTES de liberarla y se los pasamos al
  // agente en una nota DIRECTIVA (prioridad alta). Antes se liberaba sin contexto → el agente
  // llamaba getPatientAppointments, ya NO la encontraba (recién cancelada) y respondía "no tienes
  // cita" escalando (caso Raquel). Con la nota, reagenda con el MISMO profesional y duración sin
  // depender de getPatientAppointments.
  const m = (appt.meta as Record<string, any> | null) ?? {};
  // id LOCAL del profesional (= el del allowlist y el que espera getAvailability). Las citas de
  // Cláriva lo guardan en meta.professionalId; caemos a la columna FK y, por último, al ref externo.
  const profId =
    (m.professionalId as string) ?? (appt.professionalId as string | null) ?? (m.professionalExternalId as string) ?? null;
  const profName = typeof m.professionalName === "string" ? m.professionalName : null;
  const durMin = appt.endsAt ? Math.max(5, Math.round((appt.endsAt.getTime() - appt.startsAt.getTime()) / 60000)) : 30;
  const tz = appt.timezone || "America/Santiago";
  const fechaTxt = appt.startsAt.toLocaleString("es-CL", {
    weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz,
  });

  await cancelAppt("patient_reschedule");
  await tagConversation(orgId, conversationId, "Reagenda solicitada");
  const note =
    `REAGENDAR: el paciente no puede/no asistirá a su hora y YA liberé su cita anterior` +
    (profName ? ` (era con ${profName} el ${fechaTxt})` : ` (del ${fechaTxt})`) +
    `. PASO 1: si el paciente NO te dijo para cuándo quiere reagendar, PREGÚNTALE PRIMERO, con calidez, para ` +
    `qué día u horario le acomoda (ej. "¡claro! ¿para qué día te gustaría reagendar?"). NO busques ni ` +
    `ofrezcas/niegues fechas a ciegas antes de saberlo. PASO 2: con su preferencia, llama getAvailability con ` +
    (profId ? `professionalId=${profId}` : `el mismo profesional de esa cita`) +
    ` y durationMin=${durMin} (MISMO profesional y duración) y ofrece 2-3 horas reales cercanas a lo que pidió; ` +
    `agéndala con createAppointment usando el id exacto. NO necesitas getPatientAppointments (esa cita ya no está). ` +
    `Si la hora más próxima está lejos, OFRÉCELA igual en positivo ("la más cercana que tengo es ... ¿te sirve o ` +
    `prefieres que recepción te busque algo antes?") — NUNCA respondas "no hay disponibilidad hasta [fecha]" y ` +
    `derives sin ofrecer. Escala a una persona SOLO si no hay NINGÚN cupo con ese profesional en varias semanas, o si lo pide.`;
  await withTenant(orgId, (tx) =>
    tx.conversationAiNote.create({
      data: { organizationId: orgId, conversationId, body: note, active: true },
    }),
  );
  return false;
}
