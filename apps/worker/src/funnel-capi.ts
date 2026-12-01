import { getEnv } from "@conversia/config";
import { getAdminPrisma } from "@conversia/database";
import {
  CAPI_FUNNEL_PROVIDER,
  HITOS_DEL_EMBUDO,
  decidirSenalDelEmbudo,
  llaveDeIdempotencia,
  type ExtrasDelEmbudo,
  type HitoDelEmbudo,
} from "@conversia/types";
import { enqueueCapiEvent } from "./platform-events";

/**
 * SEÑALES DEL EMBUDO HACIA META ADS desde el worker, **apagadas por defecto**.
 *
 * La campaña va a optimizar por estos eventos, así que Meta tiene que recibir las señales
 * reales del negocio y no solo el clic: cuenta creada, bot atendiendo, WhatsApp conectado y
 * plan activado (los últimos con su valor en pesos, que es lo que le permite optimizar por
 * ingreso y no por volumen).
 *
 * **Nace apagado a propósito** (`FUNNEL_CAPI_ENABLED=false`): mandarle eventos a Meta es
 * irreversible —entrenan el modelo del conjunto de anuncios— y hacerlo con datos de prueba
 * o duplicados ensucia la cuenta publicitaria de forma que no se limpia. El dueño lo
 * enciende cuando la campaña esté lista, y mientras tanto la decisión de QUÉ se manda y
 * CUÁNDO queda escrita, versionada y con tests.
 *
 * Este archivo es EMISOR, igual que `apps/api/src/common/funnel-capi.ts`: de acá sale el único
 * hito que el worker presencia, `bot_activo`. El transporte (resolver el conjunto de datos de la
 * plataforma y hablarle a Meta) es `capi-funnel.ts`, que es otra cosa y está aparte.
 *
 * Idempotencia: el sello va en `integration_events` con la llave de `llaveDeIdempotencia` —el
 * nombre del hito cuando ocurre una sola vez, `hito:referencia` cuando se repite—. Un
 * reintento del worker, dos turnos del bot en paralelo o un barrido que vuelve a pasar no pueden
 * duplicar un `Purchase`: un valor contado dos veces le enseña a Meta que ese público paga el
 * doble de lo que paga.
 */

// Los hitos y la DECISIÓN viven en `@conversia/types`: los usan las dos puntas (el API
// informa cuenta creada, WhatsApp conectado, plan activado y recarga; el worker, bot activo).
// Con dos copias, el día que alguien renombre un evento la mitad de las señales llegaría con el
// nombre viejo.

/** ¿Está encendido el envío de señales del embudo? */
export function funnelCapiEnabled(): boolean {
  return getEnv().FUNNEL_CAPI_ENABLED === true;
}

/** Sello de "este hito ya se informó" (una fila por org+llave en `integration_events`). */
const PROVIDER = CAPI_FUNNEL_PROVIDER;

/**
 * Informa un hito del embudo a Meta, si corresponde. Nunca lanza: una señal de marketing
 * que falla no puede tumbar el registro de un cliente ni la respuesta de un bot.
 */
export async function informarHitoCapi(
  organizationId: string,
  hito: HitoDelEmbudo,
  opts: { valorClp?: number | null; extras?: ExtrasDelEmbudo } = {},
): Promise<{ enviado: boolean; motivo: string }> {
  try {
    const prisma = getAdminPrisma();
    const extras = opts.extras ?? {};
    const llave = llaveDeIdempotencia(hito, extras.referencia);
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { brand: true } });
    const yaEnviado = Boolean(
      await prisma.integrationEvent.findFirst({
        where: { organizationId, provider: PROVIDER, type: llave },
        select: { id: true },
      }),
    );
    const d = decidirSenalDelEmbudo({
      habilitadoPorEnv: funnelCapiEnabled(),
      brand: (org?.brand ?? "tubot").toLowerCase(),
      hito,
      yaEnviado,
      valorClp: opts.valorClp,
      referencia: extras.referencia,
    });
    if (!d.enviar) return { enviado: false, motivo: d.motivo };

    // El sello se escribe ANTES de encolar: si el proceso muere entre medio, preferimos
    // perder una señal a mandar un Purchase dos veces.
    await prisma.integrationEvent.create({
      data: {
        organizationId,
        provider: PROVIDER,
        type: llave,
        payload: { eventos: [...HITOS_DEL_EMBUDO[hito].eventos], valorClp: opts.valorClp ?? null, referencia: extras.referencia ?? null } as object,
      },
    });
    await enqueueCapiEvent({
      organizationId,
      source: `funnel:${hito}`,
      occurredAt: new Date().toISOString(),
      value: HITOS_DEL_EMBUDO[hito].conValor ? (opts.valorClp ?? null) : null,
      currency: HITOS_DEL_EMBUDO[hito].conValor ? "CLP" : null,
      extras,
    });
    return { enviado: true, motivo: "ok" };
  } catch (e) {
    console.error(`✖ Señal CAPI del embudo (${hito}):`, (e as Error).message?.slice(0, 160));
    return { enviado: false, motivo: "error" };
  }
}
