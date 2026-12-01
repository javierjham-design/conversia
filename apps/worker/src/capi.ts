import { fetchGraphWithProof, getEnv } from "@conversia/config";
import { withTenant } from "@conversia/database";
import { decryptCredential } from "./credentials";
import { resolveMetaCapiToken } from "./meta-token";
import { actionSourceFor, buildUserData, type CapiIdentity } from "./capi-payload";
import type { CapiJob } from "@conversia/types";

/** Completa la identidad del evento con los datos del contacto (email,
 *  teléfono y leadgen_id de Meta Lead Ads si vino de un formulario). */
async function resolveIdentity(job: CapiJob): Promise<CapiIdentity> {
  const identity: CapiIdentity = {
    phone: job.contactPhone ?? null,
    leadgenId: job.leadgenId ?? null,
    ctwaClid: job.ctwaClid ?? null,
  };
  if (!job.contactId) return identity;
  const contact = await withTenant(job.organizationId, (tx) =>
    tx.contact.findUnique({
      where: { id: job.contactId! },
      select: { phone: true, email: true, attributes: true, ctwaClid: true },
    }),
  ).catch(() => null);
  if (!contact) return identity;
  identity.phone = identity.phone ?? contact.phone;
  identity.email = contact.email;
  const metaLead = (contact.attributes as Record<string, any> | null)?.metaLead;
  identity.leadgenId = identity.leadgenId ?? (metaLead?.leadgenId ? String(metaLead.leadgenId) : null);
  // EL IDENTIFICADOR DEL CLIC, que es lo único que ata la conversión al anuncio.
  //
  // Lo guarda `contact-capture.ts` en `Contact.ctwaClid` cuando el primer mensaje de WhatsApp
  // trae el `referral` de un anuncio Click-to-WhatsApp. Pero los eventos automáticos
  // (`emitPlatformEvent` → cola CAPI) no lo llevan en el job —no lo tienen a mano—, y acá no se
  // leía: salían con el teléfono hasheado y nada más. Meta puede casar un teléfono con una
  // persona, pero NO con el clic que la trajo, así que la conversión no se atribuía a ninguna
  // campaña y el anuncio nunca aprendía de ella. Para eso justamente se conecta el conjunto de
  // datos: para que la campaña del cliente optimice.
  //
  // El del job manda (el emisor puede tener uno más fresco, p.ej. el `referral` de ESTE
  // mensaje); el del contacto es el respaldo y dura toda la vida del contacto.
  identity.ctwaClid = identity.ctwaClid ?? contact.ctwaClid;
  return identity;
}

/**
 * Envía un evento a Meta Conversions API según las reglas del tenant.
 * Sin credenciales o dataset → registra el error honesto en la actividad.
 */
/**
 * Cuál de los dos tokens propios del tenant va para este evento.
 *
 * El del CRM manda en los eventos del CRM —es el que Meta genera para ESE punto de conexión— y
 * cae al general cuando el tenant no cargó uno aparte (el caso normal: un solo conjunto de
 * datos). Para todo lo demás va el general, y NUNCA el del CRM: son puntos de conexión
 * distintos y Meta rechaza el token cruzado.
 *
 * Devuelve el ciphertext, no el token: así esto se puede probar sin descifrar nada.
 */
export function cifradoDelDataset(
  esDelCrm: boolean,
  cifradoCrm: string | null,
  cifradoGeneral: string | null,
): string | null {
  if (esDelCrm) return cifradoCrm ?? cifradoGeneral ?? null;
  return cifradoGeneral ?? null;
}

export async function processCapiJob(job: CapiJob): Promise<void> {
  const env = getEnv();
  const { organizationId, source } = job;

  const config = await withTenant(organizationId, async (tx) => {
    const mapping = await tx.metaEventMapping.findUnique({ where: { organizationId } });
    if (!mapping) return null;
    const rules = (mapping.rules as any[]) ?? [];
    const rule = rules.find((r) => r?.active && r?.source === source);
    const connection = await tx.metaBusinessConnection.findUnique({ where: { organizationId } });
    // Token PROPIO del dataset del CRM (asistente de Events Manager) — si
    // existe, es el que Meta espera para el punto de conexión del CRM.
    const datasetCred = mapping.crmDatasetCredentialId
      ? await tx.integrationCredential.findUnique({ where: { id: mapping.crmDatasetCredentialId } })
      : null;
    // Token del dataset GENERAL: lo carga el cliente en Ajustes › Medición de anuncios.
    const generalCred = mapping.datasetCredentialId
      ? await tx.integrationCredential.findUnique({ where: { id: mapping.datasetCredentialId } })
      : null;
    return {
      mapping,
      rule,
      mode: connection?.mode ?? null,
      datasetCredCiphertext: datasetCred?.ciphertext ?? null,
      generalCredCiphertext: generalCred?.ciphertext ?? null,
    };
  });
  // Token: prefiere la conexión Meta GENERAL (permisos del dataset); cae a CRM/env.
  const token = (await resolveMetaCapiToken(organizationId)) ?? "";

  const log = (status: string, message: string, payload: Record<string, unknown> = {}) =>
    withTenant(organizationId, (tx) =>
      tx.integrationEvent.create({
        data: { organizationId, provider: "capi", type: status === "ok" ? "capi.sent" : "capi.error", status: status === "ok" ? "ok" : "error", message, payload: payload as object },
      }),
    );

  // Modo DIRECTO: el nodo de workflow define el evento; no requiere regla.
  const eventName: string | undefined = job.eventName ?? config?.rule?.dest;
  if (!config) {
    await log("error", "Meta no está configurado (dataset/token)");
    return;
  }
  if (!eventName) {
    await log("error", `Sin regla activa para "${source}"`);
    return;
  }
  // Enrutamiento por destino: el embudo del CRM (lead.*) va a su dataset
  // EXCLUSIVO si está configurado; el resto (citas, envíos manuales, workflows)
  // al dataset general/WABA. Con crmDatasetId vacío ambos usan el mismo.
  const isCrmEvent = source === "lead.created" || source.startsWith("lead.status_changed");
  const datasetId = (isCrmEvent ? config.mapping.crmDatasetId || config.mapping.datasetId : config.mapping.datasetId) ?? null;
  if (!datasetId) {
    await log("error", "Falta configurar el dataset de conversiones");
    return;
  }
  // Token PROPIO del dataset (si el tenant lo cargó): es el que Meta genera para el punto de
  // conexión, y NO lleva appsecret_proof (no pertenece a nuestras apps).
  //
  // El del CRM manda en los eventos del CRM; para TODO lo demás va el del dataset general.
  // Antes, un evento que no era del CRM salía con el token de NUESTRA app contra el dataset
  // del cliente: Meta lo rechaza siempre, así que la cita o el workflow nunca llegaban a su
  // Administrador de eventos y el error quedaba enterrado en la actividad.
  const propio = cifradoDelDataset(isCrmEvent, config.datasetCredCiphertext, config.generalCredCiphertext);
  const datasetToken = propio ? decryptCredential(propio) : null;
  if (config.mode === "MOCK") {
    await log("ok", `[SIMULADO] ${source} → ${eventName} (conexión de desarrollo, no se envió a Meta)`, {
      simulated: true,
      dest: eventName,
    });
    return;
  }
  if (!token && !datasetToken) {
    await log("error", "Sin access token de Meta: carga el token de tu conjunto de datos en Ajustes › Medición de anuncios, o conecta Meta");
    return;
  }

  const value = job.eventName ? job.value ?? null : config.rule?.value ?? null;
  const currency = (job.eventName ? job.currency : config.rule?.currency) ?? "CLP";
  // Identidad con el máximo de señales: ph+em hasheados y, si el contacto vino
  // de un formulario de Lead Ads, lead_id (integración CRM → system_generated).
  const identity = await resolveIdentity(job);
  // Integración de CRM (Conversion Leads): la guía del punto de conexión exige
  // action_source SIEMPRE "system_generated" + custom_data.event_source="crm" +
  // lead_event_source para TODOS los eventos del embudo (con o sin lead_id).
  // Los eventos no-CRM (citas, envíos manuales) mantienen su action_source real.
  const actionSource = isCrmEvent ? "system_generated" : actionSourceFor(identity);
  const customData: Record<string, unknown> = {
    ...(value ? { value, currency } : {}),
    ...(isCrmEvent || actionSource === "system_generated" ? { event_source: "crm", lead_event_source: "TuBot CRM" } : {}),
  };
  const eventPayload: Record<string, unknown> = {
    event_name: eventName,
    event_time: Math.floor(new Date(job.occurredAt).getTime() / 1000),
    action_source: actionSource,
    event_id: `${organizationId}:${source}:${job.leadId ?? job.contactId ?? job.contactPhone ?? "anon"}:${job.occurredAt}`,
    user_data: buildUserData(identity),
    ...(Object.keys(customData).length ? { custom_data: customData } : {}),
  };
  const body: Record<string, unknown> = { data: [eventPayload] };
  if (job.test && config.mapping.testEventCode) body.test_event_code = config.mapping.testEventCode;

  try {
    const url = (t: string) => `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${datasetId}/events?access_token=${encodeURIComponent(t)}`;
    // Con token de dataset: fetch plano (sin appsecret_proof). Sin él: token
    // general con fallback de proof entre nuestras apps.
    const res = datasetToken
      ? await fetch(url(datasetToken), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      : await fetchGraphWithProof(url(token), token, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      await log("error", `Meta rechazó el evento: ${json?.error?.message ?? res.status}`, { dest: eventName });
      return;
    }
    await log("ok", `${source} → ${eventName}${job.test ? " (test)" : ""} · aceptados: ${json?.events_received ?? 1}`, {
      dest: eventName,
      test: Boolean(job.test),
    });
    // Espejo opcional a Google Analytics (switch "enviar también a Analytics").
    if (!job.test) {
      const { mirrorCapiToGa4 } = await import("./ga4.js");
      await mirrorCapiToGa4(organizationId, {
        name: eventName,
        value: value != null ? Number(value) : null,
        currency,
        contactKey: job.contactPhone ?? job.leadId ?? null,
      });
    }
  } catch (err) {
    await log("error", `Error de red hacia Meta: ${(err as Error).message.slice(0, 200)}`);
  }
}
