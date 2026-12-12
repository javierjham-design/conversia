import { getAdminPrisma, withTenant } from "@conversia/database";
import type { InboundJob } from "@conversia/types";
// `extractDocumentText` vivía acá al lado. Se movió a @conversia/agents SIN tocarle una
// línea, para que Convi (en el api) pueda leer los PDF que le mande el dueño con el mismo
// código que ya lee los que mandan los clientes por WhatsApp.
import { computeWhatsappCostUsd, extractDocumentText } from "@conversia/agents";
import { geoFromPhone } from "./phone-geo";
import { getWhatsappRatesOverride, getWhatsappRateSchedule } from "./cost-settings";
import { refundForMessage, normalizeCategory } from "./wallet";
import { buildContactCreate, buildContactUpdate } from "./contact-capture";
import { enqueueDebouncedAgentTurn } from "./agent-turn-queue";
import { guardarMedioDeMensaje } from "@conversia/storage";
import { transcribeWhatsappAudio } from "./audio";
import { storageDelWorker } from "./media-store";
import { aplicarReaccion, lastMessagePreview, leerReaccion, mapInboundType, mediaPlaceholder } from "./message-type";
import { downloadWhatsappMedia } from "./media";

import { resolveChannelAuth } from "./channel-auth";
import { estadoDesdeMeta, estadosQuePermiten } from "./message-status-order";
import { parseLeadgenChanges, processLeadgen } from "./meta-leads";
import { processMetaHealth } from "./meta-health";
import { emitPlatformEvent } from "./platform-events";
import { notifyHumanAttendedMessage } from "./notifications/human-message";
import { cancelTimersOnReply, dispatchEvent, handlePendingObjective, handleWaitReply } from "./workflow-runtime";
import { handleAppointmentResponse } from "./appointment-responses";
import { observeSendFailure, observeSendSuccess } from "./sending-health";
import { resolveAdContext } from "./meta-ads-sync";
import { estadoAlRecibir } from "./canal-atiende";

// Ventana para REABRIR una conversación cerrada cuando el paciente vuelve a escribir, en vez de
// crear una nueva (evita "conversaciones duplicadas"). Dentro de la ventana = mismo hilo; más
// allá = hilo nuevo (no revive historia vieja). Ver appointment-responses.ts (cierre al confirmar).
const CONVERSATION_REOPEN_WINDOW_DAYS = 45;

interface ParsedInbound {
  phoneNumberId: string;
  externalId: string;
  from: string;
  profileName?: string;
  type: string;
  text?: string;
  referral?: any; // objeto referral de Meta (anuncios Click-to-WhatsApp)
  payload: unknown;
}

/**
 * COEXISTENCIA — eco de un mensaje que el dueño del negocio envió A MANO desde su app
 * WhatsApp Business (webhook `smb_message_echoes`). Es un mensaje SALIENTE: `from` es el
 * número del negocio y `to` es el cliente. No existe en WABAs normales (TuBot no recibe
 * este campo), por lo que este camino es inerte para la marca 1.
 */
interface ParsedEcho {
  phoneNumberId: string;
  externalId: string; // wamid
  to: string; // número del cliente (con quien habla el dueño)
  type: string;
  text?: string;
  payload: unknown;
}

interface ParsedStatus {
  phoneNumberId: string;
  externalId: string;
  status: string;
  recipientId?: string;
  // Motivo del fallo que manda Meta en un estado "failed" (código + título/detalle).
  error?: string;
  // Info de precio de Meta (modelo per-message): categoría + si es facturable.
  pricing?: { billable?: boolean; category?: string; pricingModel?: string; conversationId?: string };
}

/** Arma un motivo legible desde el array `errors` que Meta manda en un estado failed. */
function metaStatusError(s: any): string | undefined {
  const e = Array.isArray(s?.errors) ? s.errors[0] : undefined;
  if (!e) return undefined;
  const detail = e.error_data?.details || e.message || e.title || "";
  const code = e.code != null ? `#${e.code}` : "";
  const out = `Meta ${code}: ${detail}`.replace(/\s+/g, " ").trim();
  return out.slice(0, 500);
}

/** Normaliza el payload del webhook de Meta (o del simulador, mismo formato). */
export function parseWebhook(raw: any): { messages: ParsedInbound[]; statuses: ParsedStatus[]; echoes: ParsedEcho[] } {
  const messages: ParsedInbound[] = [];
  const statuses: ParsedStatus[] = [];
  const echoes: ParsedEcho[] = [];
  for (const entry of raw?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      const phoneNumberId = value?.metadata?.phone_number_id;
      if (!phoneNumberId) continue;
      // COEXISTENCIA: ecos de mensajes que el dueño mandó a mano desde su app. El campo
      // de suscripción es `smb_message_echoes` pero el array interno es `message_echoes`.
      if (change?.field === "smb_message_echoes") {
        for (const m of value?.message_echoes ?? []) {
          echoes.push({
            phoneNumberId,
            externalId: m.id,
            to: m.to,
            type: m.type ?? "unknown",
            text: m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.image?.caption ?? m.document?.caption ?? m.video?.caption,
            payload: m,
          });
        }
        continue; // un change de ecos no trae messages/statuses normales
      }
      const profileName = value?.contacts?.[0]?.profile?.name;
      for (const m of value?.messages ?? []) {
        messages.push({
          phoneNumberId,
          externalId: m.id,
          from: m.from,
          profileName,
          type: m.type ?? "unknown",
          // Incluye el pie de foto/leyenda de imágenes, documentos y videos como texto.
          text: m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.image?.caption ?? m.document?.caption ?? m.video?.caption,
          referral: m.referral,
          payload: m,
        });
      }
      for (const s of value?.statuses ?? []) {
        statuses.push({
          phoneNumberId,
          externalId: s.id,
          status: s.status,
          recipientId: s.recipient_id,
          error: s.status === "failed" ? metaStatusError(s) : undefined,
          pricing: s.pricing
            ? { billable: s.pricing.billable, category: s.pricing.category, pricingModel: s.pricing.pricing_model, conversationId: s.conversation?.id }
            : undefined,
        });
      }
    }
  }
  return { messages, statuses, echoes };
}

/**
 * Resuelve el tenant a partir del número receptor. Lookup global (conexión
 * del worker) — ÚNICO punto donde se cruza el límite de tenant, y solo para
 * enrutar. "mock:<slug>" permite simular sin credenciales.
 */
async function resolveTenant(
  phoneNumberId: string,
): Promise<{ organizationId: string; channelConnectionId: string | null; clinicId: string | null; channelStatus: string | null } | null> {
  const prisma = getAdminPrisma();
  if (phoneNumberId.startsWith("mock:")) {
    const slug = phoneNumberId.slice(5);
    const org = await prisma.organization.findUnique({ where: { slug } });
    if (!org) return null;
    const channel = await prisma.channelConnection.findFirst({
      where: { organizationId: org.id, type: "MOCK" },
    });
    // SEGURIDAD (auditoría sim 250): sin canal MOCK el mensaje se DESCARTA. Antes
    // bastaba el slug para enrutar a cualquier org (defensa en profundidad del fix
    // del webhook: aunque algo pase el borde, sin canal de simulación no entra).
    if (!channel) return null;
    return { organizationId: org.id, channelConnectionId: channel.id, clinicId: channel.clinicId ?? null, channelStatus: channel.status };
  }
  const number = await prisma.whatsappPhoneNumber.findUnique({ where: { phoneNumberId } });
  if (!number) return null;
  // El estado del canal decide si el asistente atiende (un canal inactivo no responde ni cobra).
  const channel = number.channelConnectionId
    ? await prisma.channelConnection.findUnique({ where: { id: number.channelConnectionId }, select: { status: true } })
    : null;
  return {
    organizationId: number.organizationId,
    channelConnectionId: number.channelConnectionId,
    clinicId: number.clinicId,
    channelStatus: channel?.status ?? null,
  };
}

export async function processInbound(job: InboundJob): Promise<void> {
  // Leads de Meta Lead Ads (object=page, field=leadgen) — mismo webhook de Meta
  for (const change of parseLeadgenChanges(job.raw)) {
    try {
      await processLeadgen(change, job.internal === true);
    } catch (err) {
      console.error(`✖ Error procesando leadgen ${change.leadgen_id}:`, (err as Error).message);
    }
  }

  // Monitoreo de salud (calidad/estado de cuenta/plantillas) — early warning
  await processMetaHealth(job.raw).catch((err) =>
    console.error("✖ Error en monitoreo de salud WhatsApp:", (err as Error).message),
  );

  // Sync de COEXISTENCIA (phone_number / smb_app_state_sync / history): a nivel WABA, sin
  // phone_number_id, por eso no pasa por parseWebhook. Backfill del número + contactos del dueño.
  {
    const { processCoexistenceSync } = await import("./coexistence-sync.js");
    await processCoexistenceSync(job.raw).catch((err) =>
      console.error("✖ Error en sync de coexistencia:", (err as Error).message),
    );
  }

  // Omnicanal: DMs de Messenger (object=page) e Instagram (object=instagram)
  {
    const { parseMessagingEvents } = await import("./messaging-events.js");
    const { processMessagingEvent } = await import("./messaging-inbound.js");
    for (const ev of parseMessagingEvents(job.raw)) {
      try {
        await processMessagingEvent(ev);
      } catch (err) {
        console.error(`✖ Error procesando DM ${ev.platform}/${ev.externalId}:`, (err as Error).message);
      }
    }
  }

  const { messages, statuses, echoes } = parseWebhook(job.raw);

  for (const status of statuses) {
    const tenant = await resolveTenant(status.phoneNumberId);
    if (!tenant) continue;
    const failed = status.status === "failed";
    // §4.6 — transición MONÓTONA: Meta no garantiza el orden de los status, así que el
    // filtro por estado actual evita que un `sent`/`delivered` rezagado baje un mensaje ya
    // leído o borre un FAILED (que es el que lleva el motivo del rebote). Lo decide la
    // base en el propio UPDATE: sin leer-y-escribir, sin carrera.
    const destino = estadoDesdeMeta(status.status);
    const desde = estadosQuePermiten(destino);
    if (desde.length) {
      await withTenant(tenant.organizationId, (tx) =>
        tx.message.updateMany({
          where: { organizationId: tenant.organizationId, externalId: status.externalId, status: { in: desde } },
          data: {
            status: destino,
            // Guardamos el MOTIVO que manda Meta para que se vea en la Bandeja
            // (antes se marcaba FAILED sin razón). Solo en fallo y si vino detalle.
            ...(failed && status.error ? { error: status.error } : {}),
          },
        }),
      );
    }
    // Traza en el panel de Salud/Alertas del Super Admin: por qué rebotó el envío.
    if (failed && status.error) {
      await withTenant(tenant.organizationId, (tx) =>
        tx.integrationEvent.create({
          data: {
            organizationId: tenant.organizationId,
            provider: "whatsapp",
            type: "message.failed",
            status: "warning",
            message: status.error!,
            payload: { externalId: status.externalId, recipient: status.recipientId ?? null },
          },
        }),
      ).catch(() => undefined);
    }

    // Alerta al titular/usuarios cuando el envío se bloquea a NIVEL DE CUENTA (pago #131042 /
    // cuenta restringida #131031 en Meta) — el fallo que hoy se escapaba por llegar async por
    // webhook, sin avisar a nadie. Y aviso de recuperación cuando un mensaje se vuelve a
    // entregar. Deduplicado por incidente en Redis; best-effort, nunca rompe el webhook.
    if (failed && status.error) {
      await observeSendFailure(tenant.organizationId, status.error).catch(() => undefined);
    } else if (status.status === "delivered" || status.status === "read") {
      await observeSendSuccess(tenant.organizationId).catch(() => undefined);
    }

    // W-2 asíncrono: si el mensaje que REBOTÓ era una PLANTILLA, devuelve la bolsa.
    // Es el caso que hoy se escapa: el fallo llega por webhook, no en el envío.
    // refundForMessage es idempotente (un segundo webhook failed no devuelve dos veces).
    if (failed) {
      const msg = await withTenant(tenant.organizationId, (tx) =>
        tx.message.findFirst({ where: { externalId: status.externalId }, select: { id: true, type: true } }),
      ).catch(() => null);
      if (msg?.type === "TEMPLATE") await refundForMessage(tenant.organizationId, msg.id).catch(() => undefined);
    }

    // Costo que cobra Meta por el mensaje (modelo per-message). Meta manda el objeto
    // `pricing` en el estado; registramos UN usage_event SIEMPRE que venga la categoría
    // (aunque billable sea false — así medimos el volumen real de servicio con costo 0
    // antes del cobro), con el `billable` tal como llegó. Dedupe por externalId. El
    // usage_event es la VERDAD de Meta; el asiento service_send del ledger es la
    // ESTIMACIÓN al enviar: NUNCA se suman, se concilian por externalId (ver service-metering.ts).
    if (status.pricing?.category) {
      await withTenant(tenant.organizationId, async (tx) => {
        const already = await tx.usageEvent.findFirst({
          where: { type: "whatsapp_message", meta: { path: ["externalId"], equals: status.externalId } },
          select: { id: true },
        });
        if (already) return;
        const country = geoFromPhone(String(status.recipientId ?? "")).country;
        const overrides = await getWhatsappRatesOverride();
        const schedule = await getWhatsappRateSchedule();
        // Categoría CRUDA: computeWhatsappCostUsd mapea las desconocidas a 0 solo.
        const costUsd = computeWhatsappCostUsd(status.pricing!.category, country, overrides, { at: new Date(), schedule });
        await tx.usageEvent.create({
          data: {
            organizationId: tenant.organizationId,
            type: "whatsapp_message",
            quantity: 1,
            costUsd,
            meta: {
              externalId: status.externalId,
              category: status.pricing!.category,
              billable: status.pricing!.billable ?? null,
              pricingModel: status.pricing!.pricingModel ?? null,
              country,
              conversationId: status.pricing!.conversationId ?? null,
            },
          },
        });
        // Una etiqueta de categoría inesperada NO puede dejar el costo en 0 en silencio:
        // avisa (consola + Salud del Super Admin) para revisar el mapeo contra Meta.
        if (typeof normalizeCategory(status.pricing!.category) === "object") {
          console.warn(
            `⚠ webhook: categoría de costo no reconocida "${status.pricing!.category}" (org ${tenant.organizationId}, ext ${status.externalId}, billable ${status.pricing!.billable}) — costo quedó en 0`,
          );
          await tx.integrationEvent.create({
            data: {
              organizationId: tenant.organizationId,
              provider: "whatsapp",
              type: "pricing.unknown_category",
              status: "warning",
              message: `Categoría de costo no reconocida: "${status.pricing!.category}" (billable ${status.pricing!.billable})`,
              payload: { externalId: status.externalId, category: status.pricing!.category, billable: status.pricing!.billable ?? null },
            },
          });
        }
      });
    }
  }

  for (const msg of messages) {
    const tenant = await resolveTenant(msg.phoneNumberId);
    if (!tenant) {
      console.warn(`⚠ Mensaje para número desconocido ${msg.phoneNumberId} — descartado`);
      continue;
    }
    const { organizationId } = tenant;
    const tipoDelMensaje = mapInboundType(msg.type);

    /**
     * D1.c — UNA REACCIÓN NO ES UN MENSAJE.
     *
     * Meta manda el ❤️ a un mensaje del bot como un `messages[]` más. Creado como mensaje,
     * aparecía en el hilo como una burbuja suelta con body `[reaction]`, empujaba la
     * conversación arriba en la lista y, lo peor, entraba al historial del agente, que
     * contestaba como si el cliente hubiera escrito algo.
     *
     * Lo correcto es marcar el mensaje reaccionado y avisar por tiempo real. Si no lo
     * encontramos (reacción a algo anterior a nosotros, o a un mensaje de otro canal) se
     * ignora en silencio: no hay nada que mostrar y no es un error.
     */
    if (tipoDelMensaje === "REACTION") {
      const r = leerReaccion(msg.payload);
      if (!r) {
        console.debug(`· Reacción sin message_id — ignorada (${msg.externalId})`);
        continue;
      }
      const conversationId = await withTenant(organizationId, async (tx) => {
        const target = await tx.message.findFirst({
          where: { externalId: r.externalId },
          select: { id: true, conversationId: true, payload: true },
        });
        if (!target) return null;
        const { reactions } = aplicarReaccion(target.payload, {
          emoji: r.emoji,
          from: msg.from,
          at: new Date().toISOString(),
        });
        await tx.message.update({
          where: { id: target.id },
          data: { payload: { ...((target.payload as object) ?? {}), reactions } as object },
        });
        return target.conversationId;
      });
      if (!conversationId) {
        console.debug(`· Reacción a un mensaje que no tenemos (${r.externalId}) — ignorada`);
        continue;
      }
      const { publishRealtime } = await import("./realtime.js");
      await publishRealtime(organizationId, { type: "message.updated", conversationId });
      continue;
    }

    // Notas de voz: descargar y transcribir el audio para usarlo como texto del
    // agente (fuera de la transacción: es una llamada de red). Degrada a "[audio]".
    let text = msg.text;
    let transcribed = false;
    let audioDescargado: { bytes: Buffer; mime: string } | null = null;
    if (!text && (msg.type === "audio" || msg.type === "voice")) {
      const mediaId = (msg.payload as any)?.audio?.id ?? (msg.payload as any)?.voice?.id;
      // Switch por tenant (org.settings.transcription.enabled; activada por defecto).
      const transcriptionOn = await withTenant(organizationId, async (tx) => {
        const org = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
        return ((org?.settings as any)?.transcription?.enabled ?? true) !== false;
      });
      if (mediaId && transcriptionOn) {
        // El media se descarga con el token de la WABA receptora (por-canal).
        const auth = await resolveChannelAuth(organizationId, { phoneNumberId: msg.phoneNumberId });
        // D4.c — los bytes se guardan AL INGRESO porque ya están en memoria para transcribir.
        // No se puede guardar todavía: el mensaje aún no existe, así que se retienen acá y se
        // escriben después de crearlo, con su id de verdad.
        const t = await transcribeWhatsappAudio(String(mediaId), auth.accessToken, async (bytes, mime) => {
          audioDescargado = { bytes, mime };
        });
        if (t) {
          text = t;
          transcribed = true;
        }
      }
    }

    // Documentos (PDF, texto): extraemos su TEXTO para que el bot pueda LEERLOS. Se guarda
    // en el payload (NO en el body, para no ensuciar el hilo del humano); el agente lo lee
    // al armar su contexto. Degrada con gracia si el formato no se soporta o falla.
    let documentText: string | null = null;
    if (msg.type === "document") {
      const docMedia = (msg.payload as any)?.document;
      const mediaId = docMedia?.id;
      const readingOn = await withTenant(organizationId, async (tx) => {
        const org = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
        return ((org?.settings as any)?.documentReading?.enabled ?? true) !== false;
      });
      if (mediaId && readingOn) {
        const auth = await resolveChannelAuth(organizationId, { phoneNumberId: msg.phoneNumberId });
        const dl = await downloadWhatsappMedia(String(mediaId), auth.accessToken);
        if (dl) documentText = await extractDocumentText(dl.buffer, dl.mimeType, docMedia?.filename);
      }
    }

    const result = await withTenant(organizationId, async (tx) => {
      // Idempotencia por wamid
      const dup = await tx.message.findUnique({
        where: { organizationId_externalId: { organizationId, externalId: msg.externalId } },
        select: { conversationId: true },
      });
      // §8.3 — en el camino duplicado devolvemos igual la conversación: hay que poder
      // comprobar si el turno quedó pendiente (si no, el bot queda mudo para siempre).
      if (dup) return { duplicate: true as const, conversationId: dup.conversationId };

      // Contacto por identidad de canal
      const channelType = msg.phoneNumberId.startsWith("mock:") ? "MOCK" : "WHATSAPP_CLOUD";
      let identity = await tx.contactIdentity.findUnique({
        where: {
          organizationId_channelType_externalId: {
            organizationId,
            channelType,
            externalId: msg.from,
          },
        },
        include: { contact: true },
      });
      let contact = identity?.contact ?? null;
      // Captura MÁXIMA desde Meta: perfil (separado del nombre real), teléfono
      // E.164, país inferido, atribución CTWA (referral) + payload crudo.
      const parsedContact = { waId: msg.from, profileName: msg.profileName ?? null, referral: msg.referral };
      if (!contact) {
        // Antes de crear uno nuevo: ¿ya existe un contacto con este MISMO teléfono
        // (p. ej. creado por Cláriva al agendar, o importado)? Si sí, se reusa y se le
        // adjunta la identidad de WhatsApp — así el recordatorio (que salió por ese
        // contacto) y la respuesta del paciente quedan en el MISMO contacto/conversación,
        // en vez de fragmentarse en un contacto nuevo que cae a recepción.
        const normPhone = geoFromPhone(msg.from).phone; // E.164 "+56912345678"
        // Matcheo TOLERANTE al formato: el import histórico de pacientes guardó teléfonos
        // SIN "+" ("56912345678") mientras WhatsApp entra como "+56912345678". Buscando solo
        // por el formato exacto NO cruzaba → se creaba un contacto nuevo que caía a recepción
        // (duplicado). Probamos las variantes equivalentes: con/sin "+" y el core de 9 dígitos.
        const digits = normPhone.replace(/\D/g, ""); // "56912345678"
        const candidates = new Set<string>();
        if (normPhone) {
          candidates.add(normPhone);
          candidates.add(digits);
          if (digits.startsWith("56") && digits.length === 11) {
            const core9 = digits.slice(2); // "912345678"
            candidates.add(core9);
            candidates.add("+" + core9);
          }
        }
        const byPhone = candidates.size
          ? await tx.contact.findFirst({ where: { organizationId, phone: { in: [...candidates] }, deletedAt: null }, orderBy: { createdAt: "asc" } })
          : null;
        if (byPhone) {
          contact = byPhone;
          const upd = buildContactUpdate(contact, parsedContact, new Date());
          // Self-heal: normaliza el teléfono guardado a E.164 "+..." si estaba en otro
          // formato, para que futuros cruces (y la BD) queden consistentes.
          const data = normPhone && contact.phone !== normPhone ? { ...upd, phone: normPhone } : upd;
          await tx.contact.update({ where: { id: contact.id }, data });
        } else {
          contact = await tx.contact.create({
            data: { organizationId, clinicId: tenant.clinicId, ...buildContactCreate(parsedContact, new Date()) },
          });
        }
        await tx.contactIdentity.create({
          data: { organizationId, contactId: contact.id, channelType, externalId: msg.from },
        });
      } else {
        await tx.contact.update({ where: { id: contact.id }, data: buildContactUpdate(contact, parsedContact, new Date()) });
      }

      // Conversación abierta o nueva
      let conversation = await tx.conversation.findFirst({
        where: { contactId: contact.id, status: { in: ["OPEN", "PENDING"] } },
        orderBy: { createdAt: "desc" },
      });
      // REABRIR el hilo reciente en vez de crear uno nuevo: appointment-responses cierra la
      // conversación al confirmar la cita ("se reabre sola si el paciente vuelve a escribir"),
      // pero nadie la reabría → cada respuesta posterior abría una conversación NUEVA y se veían
      // "duplicadas" (caso Margarita: 4 hilos, todos con "Tu cita quedó confirmada ✅"). Mantiene
      // UN hilo por paciente/canal mientras vuelva dentro de la ventana.
      if (!conversation && tenant.channelConnectionId) {
        const recent = await tx.conversation.findFirst({
          where: {
            contactId: contact.id,
            channelConnectionId: tenant.channelConnectionId,
            status: "CLOSED",
            lastMessageAt: { gte: new Date(Date.now() - CONVERSATION_REOPEN_WINDOW_DAYS * 24 * 3600 * 1000) },
          },
          orderBy: { lastMessageAt: "desc" },
        });
        if (recent) conversation = await tx.conversation.update({ where: { id: recent.id }, data: { status: "OPEN" } });
      }
      let started = false;
      if (!conversation) {
        const channel = tenant.channelConnectionId
          ? await tx.channelConnection.findUnique({ where: { id: tenant.channelConnectionId } })
          : null;
        conversation = await tx.conversation.create({
          data: {
            organizationId,
            clinicId: tenant.clinicId,
            contactId: contact.id,
            channelConnectionId: tenant.channelConnectionId,
            activeAgentId: channel?.defaultAgentId ?? null,
            status: "OPEN",
          },
        });
        started = true;
      } else if (tenant.channelConnectionId && conversation.channelConnectionId !== tenant.channelConnectionId) {
        // Reatar la conversación al canal que REALMENTE recibió este mensaje. Si el
        // canal se reconectó/renombró/recreó, el puntero viejo quedaba muerto y el
        // envío caía a "primer número activo" → número/token equivocado → #133010.
        // Así la respuesta sale SIEMPRE por el mismo número con el que habló.
        await tx.conversation.update({
          where: { id: conversation.id },
          data: { channelConnectionId: tenant.channelConnectionId },
        });
        conversation = { ...conversation, channelConnectionId: tenant.channelConnectionId };
      }
      // Canal inactivo o en error: el mensaje se guarda igual (el cliente no pierde historial),
      // nadie responde solo, y la conversación queda PENDIENTE para que la bandeja la muestre.
      const estado = estadoAlRecibir(tenant.channelStatus, conversation.status);
      if (estado !== conversation.status) {
        conversation = await tx.conversation.update({ where: { id: conversation.id }, data: { status: estado as never } });
      }

      const mensajeCreado = await tx.message.create({
        data: {
          organizationId,
          conversationId: conversation.id,
          direction: "INBOUND",
          // D1 — el mapeo vive en `message-type.ts`, probado tipo por tipo. Antes acá
          // conocíamos cuatro tipos y TODO lo demás caía en TEXT con body `[sticker]`.
          type: tipoDelMensaje,
          body: text ?? mediaPlaceholder(tipoDelMensaje, msg.payload),
          payload: {
            ...(msg.payload as object),
            ...(transcribed ? { transcribed: true } : {}),
            ...(documentText ? { documentText } : {}),
          } as object,
          externalId: msg.externalId,
          status: "DELIVERED",
          authorType: "CONTACT",
          sentAt: new Date(),
        },
      });
      // D4.c — el audio ya descargado se guarda ahora que el mensaje tiene id. Nunca lanza:
      // si el bucket falla, el turno del cliente NO se cae por eso.
      if (audioDescargado) {
        await guardarMedioDeMensaje(storageDelWorker(), tx as never, {
          organizationId,
          messageId: mensajeCreado.id,
          kind: "audio",
          body: audioDescargado.bytes,
          mime: audioDescargado.mime,
        });
      }
      if (transcribed) {
        // Registro de uso: cada transcripción tiene un costo (nota de voz → texto).
        await tx.usageEvent.create({
          data: { organizationId, type: "audio_transcription", quantity: 1, meta: { conversationId: conversation.id } },
        });
      }
      await tx.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessageAt: new Date(),
          lastMessagePreview: lastMessagePreview({ type: tipoDelMensaje, body: text, payload: msg.payload, transcribed }).slice(0, 120),
          unreadCount: { increment: 1 },
        },
      });

      return { duplicate: false as const, conversationId: conversation.id, contactId: contact.id, started };
    });

    if (result.duplicate) {
      // §8.3 — DUPLICADO significa que este job de ingreso se está REINTENTANDO: el mensaje
      // ya quedó persistido en el intento anterior. Si en ese intento el turno nunca llegó a
      // encolarse (falló un efecto secundario intermedio), el bot quedaba MUDO para siempre.
      // Reencolamos SOLO si la conversación sigue sin respuesta; el encolado es idempotente
      // por jobId, así que repetirlo es inofensivo.
      try {
        const sinResponder = await withTenant(organizationId, (tx) =>
          conversationAwaitingReply(tx, organizationId, result.conversationId),
        );
        if (sinResponder) {
          await enqueueDebouncedAgentTurn({ organizationId, conversationId: result.conversationId });
        }
      } catch (err) {
        console.error(
          `✖ Error al rescatar el turno de un ingreso duplicado (${result.conversationId}):`,
          (err as Error).message,
        );
      }
      continue;
    }

    // Marca de inicio del ciclo de este mensaje: para saber qué runs de flujo lo
    // "tomaron" (arrancaron por él) y así el agente por defecto sea un FALLBACK,
    // no un bot omnipotente que compite con los flujos.
    const cycleStart = new Date();

    // §8.3 — cada efecto secundario va en su PROPIO try/catch. El mensaje ya está persistido:
    // si uno de estos falla, el job NO debe reintentarse desde cero (reintento = duplicado) ni
    // impedir que el turno del agente llegue a encolarse más abajo. Antes, un fallo acá dejaba
    // al bot MUDO para esa conversación.
    // Bandeja en vivo: nuevo mensaje entrante + conteos del clasificador.
    try {
      const { publishRealtime } = await import("./realtime.js");
      await publishRealtime(organizationId, { type: "message.created", conversationId: result.conversationId });
      await publishRealtime(organizationId, { type: "counters.dirty" });
    } catch (err) {
      console.error(`✖ Error al publicar en tiempo real (${result.conversationId}):`, (err as Error).message);
    }

    // Sincronización unidireccional a HubSpot (si el tenant la activó)
    try {
      const { enqueueHubspotContact } = await import("./hubspot.js");
      await enqueueHubspotContact(organizationId, result.contactId);
    } catch (err) {
      console.error(`✖ Error al sincronizar con HubSpot (${result.contactId}):`, (err as Error).message);
    }

    // El contacto respondió → cancelar seguimientos pendientes
    try {
      await cancelTimersOnReply(organizationId, result.conversationId);
    } catch (err) {
      console.error(`✖ Error al cancelar seguimientos (${result.conversationId}):`, (err as Error).message);
    }
    // …y continuar por la rama "Sí, respondió" los nodos "¿El contacto respondió?".
    await handleWaitReply(organizationId, result.conversationId).catch((err) => {
      console.error(`✖ Error al reanudar "¿respondió?" (${result.conversationId}):`, (err as Error).message);
      return false;
    });

    // AGENDA-2: ¿es una respuesta al recordatorio (Confirmar/Reagendar)? Si la
    // maneja (confirma la cita / deriva a recepción), no seguimos al agente ni
    // al trigger message_received para no improvisar sobre la cita.
    const apptResponse = await handleAppointmentResponse(organizationId, result.conversationId, result.contactId, text).catch((err) => {
      console.error(`✖ Error en respuesta de recordatorio (${result.conversationId}):`, (err as Error).message);
      return false;
    });
    if (apptResponse) continue;

    // Disparar workflows (conversación iniciada y mensaje recibido)
    const base = {
      organizationId,
      conversationId: result.conversationId,
      contactId: result.contactId,
      data: { text: text ?? "", isFirstMessage: result.started, channel: "whatsapp" },
      occurredAt: new Date().toISOString(),
    };
    // §8.3 — cada disparo aislado: si un flujo o un evento falla, se registra y se sigue.
    // El turno del agente (más abajo) NO puede perderse por esto.
    if (result.started) {
      try {
        await dispatchEvent({ ...base, type: "conversation_started" });
      } catch (err) {
        console.error(`✖ Error en flujos de conversación iniciada (${result.conversationId}):`, (err as Error).message);
      }
      try {
        await emitPlatformEvent(organizationId, "conversation.started", {
          conversationId: result.conversationId,
          contactId: result.contactId,
        });
      } catch (err) {
        console.error(`✖ Error al emitir conversation.started (${result.conversationId}):`, (err as Error).message);
      }
    }
    try {
      await dispatchEvent({ ...base, type: "message_received" });
    } catch (err) {
      console.error(`✖ Error en flujos de mensaje recibido (${result.conversationId}):`, (err as Error).message);
    }
    try {
      await emitPlatformEvent(organizationId, "message.received", {
        conversationId: result.conversationId,
        text: (text ?? "").slice(0, 200),
      });
    } catch (err) {
      console.error(`✖ Error al emitir message.received (${result.conversationId}):`, (err as Error).message);
    }
    try {
      await notifyHumanAttendedMessage(organizationId, result.conversationId, text ?? "");
    } catch (err) {
      console.error(`✖ Error al notificar atención humana (${result.conversationId}):`, (err as Error).message);
    }

    // Anuncios Click-to-WhatsApp: la atribución (ctwa_clid/ad_id/referral crudo)
    // ya la guardó buildContactCreate/Update en columnas estructuradas + meta;
    // aquí solo disparamos el flujo click_to_chat con los datos del anuncio.
    if (msg.referral && result.started) {
      const ref = msg.referral;
      const adId = ref.source_id ?? null;
      // Resuelve la campaña del anuncio (catálogo cacheado + sync puntual si falta)
      // para que las selecciones por campaña coincidan sin perder leads.
      const adCtx = adId ? await resolveAdContext(organizationId, String(adId)).catch(() => null) : null;
      // Persistir la campaña en el contacto → filtro "origen: campaña" en Contactos.
      if (adCtx?.campaignId) {
        await withTenant(organizationId, (tx) => tx.contact.update({ where: { id: result.contactId }, data: { campaignId: adCtx.campaignId } })).catch(() => undefined);
      }
      const referral = {
        ad_id: adId ?? ref.source_url ?? null,
        campaign_id: adCtx?.campaignId ?? null,
        campaign_name: adCtx?.campaignName ?? null,
        ad_name: adCtx?.adName ?? null,
        ctwa_clid: ref.ctwa_clid ?? null,
        headline: ref.headline ?? null,
        source_type: ref.source_type ?? null,
      };
      await dispatchEvent({ ...base, type: "click_to_chat", data: { ...base.data, ...referral } });
    }

    // Objetivo multi-turno pendiente (nodo ai_objective): el agente a cargo
    // responde con el objetivo, se re-evalúa y el run se reanuda al resolverse.
    const objectiveHandled = await handlePendingObjective(organizationId, result.conversationId).catch((err) => {
      console.error(`✖ Error en objetivo pendiente (${result.conversationId}):`, (err as Error).message);
      return false;
    });

    // Respuesta del agente activo (bot por defecto del canal) — SOLO como FALLBACK.
    // Se suprime si, en este ciclo, un flujo "tomó" el mensaje:
    //   (a) el objetivo ya corrió el turno;
    //   (b) un flujo ejecutó un agente (run_agent) para esta conversación; o
    //   (c) un flujo ARRANCÓ por este mensaje y quedó esperando (p. ej. promo →
    //       «¿El contacto respondió?»): el flujo es dueño de la conversación aunque
    //       aún no haya corrido su agente. Así el bot por defecto deja de competir
    //       (ya no hace falta «Pausar IA» al inicio del flujo).
    const flowTookMessage =
      objectiveHandled ||
      Boolean(
        await withTenant(organizationId, (tx) =>
          tx.workflowRunStep.findFirst({
            where: {
              nodeType: "run_agent",
              status: "COMPLETED",
              // SOLO pasos de ESTE ciclo (este mensaje). Con la ventana fija de 60s
              // que había antes, el run_agent que respondió el mensaje ANTERIOR
              // suprimía el turno del mensaje SIGUIENTE si el contacto contestaba
              // en <60s → la IA quedaba MUDA (caso Salinas: flujo del flyer
              // responde el 1.er mensaje y el 2.º jamás obtenía respuesta).
              startedAt: { gte: cycleStart },
              run: { conversationId: result.conversationId },
            },
          }),
        ),
      ) ||
      Boolean(
        await withTenant(organizationId, (tx) =>
          // Un flujo WAITING arrancado por este mensaje solo "toma" la conversación si ya
          // le HABLÓ al cliente (o corrió un agente) antes de quedarse esperando. Un flujo
          // PASIVO cuyo primer nodo es una espera (p.ej. seguimiento de no-respuesta) NO
          // debe silenciar la respuesta/derivación inicial del bot (caso GIGI/Marcelo:
          // los leads nuevos quedaban sin apertura y 2 h después recibían el nudge).
          tx.workflowRunStep.findFirst({
            where: {
              status: "COMPLETED",
              nodeType: { in: ["send_text", "send_template", "run_agent", "ai_objective"] },
              run: { conversationId: result.conversationId, status: "WAITING", startedAt: { gte: cycleStart } },
            },
            select: { id: true },
          }),
        ),
      );
    if (!flowTookMessage) {
      // DEBOUNCE de ráfagas: no corremos el turno aquí mismo; lo encolamos con una ventana
      // para que, si el contacto sigue escribiendo, se agrupen todos sus mensajes en UNA
      // respuesta (mejor UX + menos costo). El turno lo corre el agentTurnWorker.
      //
      // §8.3 — este error NO se traga: si el encolado falla, el job de ingreso debe FALLAR
      // para que BullMQ lo reintente; en el reintento el mensaje es duplicado y el rescate
      // de arriba vuelve a encolar el turno. Tragarlo dejaba al bot mudo en silencio.
      await enqueueDebouncedAgentTurn({ organizationId, conversationId: result.conversationId });
    }

  }

  // ---- COEXISTENCIA: ecos de mensajes que el DUEÑO respondió a mano desde su app ----
  // Se pintan en la Bandeja como SALIENTES (humano), para que la conversación esté
  // completa aunque no hayan salido por la API. No disparan al agente ni abren ventana.
  // Camino inerte para TuBot (sus WABAs no envían `smb_message_echoes`).
  for (const echo of echoes) {
    const tenant = await resolveTenant(echo.phoneNumberId);
    if (!tenant) {
      console.warn(`⚠ Eco para número desconocido ${echo.phoneNumberId} — descartado`);
      continue;
    }
    const { organizationId } = tenant;
    const result = await withTenant(organizationId, async (tx) => {
      // Idempotencia por wamid: si el bot ya envió ESTE mensaje por API (mismo wamid) o el
      // eco ya se procesó, no se duplica. Reusa el unique (organizationId, externalId).
      const dup = await tx.message.findUnique({
        where: { organizationId_externalId: { organizationId, externalId: echo.externalId } },
      });
      if (dup) return null;

      // El contacto es el CLIENTE (echo.to); el dueño (from) es el negocio.
      let identity = await tx.contactIdentity.findUnique({
        where: { organizationId_channelType_externalId: { organizationId, channelType: "WHATSAPP_CLOUD", externalId: echo.to } },
        include: { contact: true },
      });
      let contact = identity?.contact ?? null;
      if (!contact) {
        const normPhone = geoFromPhone(echo.to).phone;
        const digits = normPhone.replace(/\D/g, "");
        const candidates = new Set<string>();
        if (normPhone) {
          candidates.add(normPhone);
          candidates.add(digits);
          if (digits.startsWith("56") && digits.length === 11) {
            const core9 = digits.slice(2);
            candidates.add(core9);
            candidates.add("+" + core9);
          }
        }
        const byPhone = candidates.size
          ? await tx.contact.findFirst({ where: { organizationId, phone: { in: [...candidates] }, deletedAt: null }, orderBy: { createdAt: "asc" } })
          : null;
        contact = byPhone ?? (await tx.contact.create({
          data: { organizationId, clinicId: tenant.clinicId, ...buildContactCreate({ waId: echo.to, profileName: null }, new Date()) },
        }));
        if (!identity) {
          await tx.contactIdentity.create({
            data: { organizationId, contactId: contact.id, channelType: "WHATSAPP_CLOUD", externalId: echo.to },
          });
        }
      }

      let conversation = await tx.conversation.findFirst({
        where: { contactId: contact.id, status: { in: ["OPEN", "PENDING"] } },
        orderBy: { createdAt: "desc" },
      });
      // Igual que en el ingreso del paciente: reabre el hilo reciente (si la clínica responde
      // manualmente a un paciente cuya conversación se cerró) en vez de crear un duplicado.
      if (!conversation && tenant.channelConnectionId) {
        const recent = await tx.conversation.findFirst({
          where: {
            contactId: contact.id,
            channelConnectionId: tenant.channelConnectionId,
            status: "CLOSED",
            lastMessageAt: { gte: new Date(Date.now() - CONVERSATION_REOPEN_WINDOW_DAYS * 24 * 3600 * 1000) },
          },
          orderBy: { lastMessageAt: "desc" },
        });
        if (recent) conversation = await tx.conversation.update({ where: { id: recent.id }, data: { status: "OPEN" } });
      }
      if (!conversation) {
        conversation = await tx.conversation.create({
          data: {
            organizationId,
            clinicId: tenant.clinicId,
            contactId: contact.id,
            channelConnectionId: tenant.channelConnectionId,
            status: "OPEN",
          },
        });
      }

      const tipoDelEco = mapInboundType(echo.type);
      await tx.message.create({
        data: {
          organizationId,
          conversationId: conversation.id,
          direction: "OUTBOUND",
          // D1 — mismo mapeo que el entrante (antes era este ternario COPIADO, que es
          // como los dos se fueron quedando sin sticker, ubicación ni contacto).
          type: tipoDelEco,
          body: echo.text ?? mediaPlaceholder(tipoDelEco, echo.payload),
          // authorType USER + origin:"app" = respuesta HUMANA escrita desde la app del dueño
          // (no la IA). No existe un AuthorType "APP" en el enum; se marca en el payload.
          payload: { ...(echo.payload as object), origin: "app" } as object,
          externalId: echo.externalId,
          status: "DELIVERED",
          authorType: "USER",
          visibility: "PUBLIC",
          sentAt: new Date(),
        },
      });
      await tx.conversation.update({
        where: { id: conversation.id },
        data: { lastMessageAt: new Date(), lastMessagePreview: lastMessagePreview({ type: tipoDelEco, body: echo.text, payload: echo.payload }).slice(0, 120) },
      });
      return { conversationId: conversation.id };
    });
    if (!result) continue; // duplicado
    // §5 — El dueño contestó a mano: el bot se CALLA en este chat (y vuelve solo pasado el
    // plazo del canal, 2 h por defecto). Antes el eco solo se pintaba, así que el bot
    // seguía respondiendo en paralelo y el cliente recibía dos respuestas a lo mismo.
    // Aislado: un fallo acá no puede hacer reintentar el job ni perder el eco.
    try {
      const { pauseAiForOwnerEcho } = await import("./coexistence-pause.js");
      await pauseAiForOwnerEcho(organizationId, result.conversationId, tenant.channelConnectionId);
    } catch (err) {
      console.error(`✖ Error al pausar la IA por eco del dueño (${result.conversationId}):`, (err as Error).message);
    }
    // §8.3 — los ECOS de coexistencia NO disparan al agente (son mensajes que el DUEÑO ya
    // respondió a mano desde su app): acá NO se reencola ningún turno, o el bot le
    // contestaría al propio dueño. Solo se refresca la Bandeja, aislado para que un fallo
    // de tiempo real no haga reintentar el job.
    try {
      const { publishRealtime } = await import("./realtime.js");
      await publishRealtime(organizationId, { type: "message.created", conversationId: result.conversationId });
      await publishRealtime(organizationId, { type: "counters.dirty" });
    } catch (err) {
      console.error(`✖ Error al publicar eco en tiempo real (${result.conversationId}):`, (err as Error).message);
    }
  }
}

/**
 * ¿La conversación quedó SIN respuesta después del último mensaje ENTRANTE? (§8.3)
 *
 * Se usa en el camino "duplicado" del ingreso: cuando el job se reintenta, el mensaje ya está
 * persistido y antes se salía con `continue`; si en el intento anterior el turno nunca llegó a
 * encolarse, el bot quedaba MUDO para siempre. Con esto se reencola SOLO cuando de verdad
 * nadie respondió todavía (y el encolado es idempotente por jobId).
 */
export async function conversationAwaitingReply(
  tx: { message: { findFirst: (args: any) => Promise<{ createdAt: Date } | null> } },
  organizationId: string,
  conversationId: string,
): Promise<boolean> {
  const ultimoEntrante = await tx.message.findFirst({
    where: { organizationId, conversationId, direction: "INBOUND" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!ultimoEntrante) return false;
  const respuesta = await tx.message.findFirst({
    where: {
      organizationId,
      conversationId,
      direction: "OUTBOUND",
      createdAt: { gte: ultimoEntrante.createdAt },
    },
    select: { createdAt: true },
  });
  return !respuesta;
}
