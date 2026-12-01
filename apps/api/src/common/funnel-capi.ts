import { getEnv } from "@conversia/config";
import {
  CAPI_FUNNEL_PROVIDER,
  HITOS_DEL_EMBUDO,
  decidirSenalDelEmbudo,
  llaveDeIdempotencia,
  type ExtrasDelEmbudo,
  type HitoDelEmbudo,
} from "@conversia/types";
import type { PrismaService } from "../prisma.service";
import type { QueueService } from "../queues";

/**
 * SEÑALES DEL EMBUDO hacia Meta Ads desde el API: **cuenta creada**, **WhatsApp conectado**,
 * **plan activado**, **recarga** y **compra sin cuenta** (el worker informa "bot activo", que es
 * lo único que ve él).
 *
 * Este archivo es el EMISOR: presencia el hecho, decide si corresponde, escribe el sello de
 * idempotencia y encola. El worker es el transporte y vuelve a decidir con lo que pudo cambiar
 * mientras el job esperaba (`decidirEntregaDelEmbudo`).
 *
 * Nace APAGADO (`FUNNEL_CAPI_ENABLED=false`) porque mandarle eventos a Meta es irreversible
 * —entrenan el modelo del conjunto de anuncios— y hacerlo con datos de prueba ensucia la cuenta
 * publicitaria de forma que no se limpia.
 *
 * ## El sello
 *
 * Se escribe ANTES de encolar: si el proceso muere entre medio, preferimos perder una señal a
 * mandar un `Purchase` dos veces (un valor contado doble le enseña a Meta que ese público paga el
 * doble de lo que paga, y la campaña sube la puja hasta dejar de ser rentable).
 *
 * La llave la da `llaveDeIdempotencia`: el nombre del hito cuando ocurre una sola vez en la vida
 * de una cuenta, y `hito:referencia` cuando se repite. Esa distinción es la que permite que la
 * **segunda** recarga del mismo cliente sí llegue a Meta — sellada solo por nombre, el valor de
 * por vida que ve la campaña quedaría congelado en la primera compra.
 */
export async function informarHitoCapiApi(
  prisma: Pick<PrismaService, "admin">,
  queues: Pick<QueueService, "capi">,
  organizationId: string,
  hito: HitoDelEmbudo,
  opts: { valorClp?: number | null; extras?: ExtrasDelEmbudo } = {},
): Promise<{ enviado: boolean; motivo: string }> {
  try {
    const admin = prisma.admin;
    const extras = opts.extras ?? {};
    const llave = llaveDeIdempotencia(hito, extras.referencia);
    const org = await admin.organization.findUnique({ where: { id: organizationId }, select: { brand: true } });
    const yaEnviado = Boolean(
      await admin.integrationEvent.findFirst({
        where: { organizationId, provider: CAPI_FUNNEL_PROVIDER, type: llave },
        select: { id: true },
      }),
    );
    const d = decidirSenalDelEmbudo({
      habilitadoPorEnv: getEnv().FUNNEL_CAPI_ENABLED === true,
      brand: (org?.brand ?? "tubot").toLowerCase(),
      hito,
      yaEnviado,
      valorClp: opts.valorClp,
      referencia: extras.referencia,
    });
    if (!d.enviar) return { enviado: false, motivo: d.motivo };

    await admin.integrationEvent.create({
      data: {
        organizationId,
        provider: CAPI_FUNNEL_PROVIDER,
        type: llave,
        payload: { eventos: [...HITOS_DEL_EMBUDO[hito].eventos], valorClp: opts.valorClp ?? null, referencia: extras.referencia ?? null } as object,
      },
    });
    await queues.capi.add(
      "send",
      {
        organizationId,
        source: `funnel:${hito}`,
        occurredAt: new Date().toISOString(),
        value: HITOS_DEL_EMBUDO[hito].conValor ? (opts.valorClp ?? null) : null,
        currency: HITOS_DEL_EMBUDO[hito].conValor ? "CLP" : null,
        extras,
      },
      { attempts: 5, backoff: { type: "exponential", delay: 5000 } },
    );
    return { enviado: true, motivo: "ok" };
  } catch (e) {
    // Una señal de marketing que falla NO puede tumbar un registro ni un cobro.
    console.error(`✖ Señal CAPI del embudo (${hito}):`, (e as Error).message?.slice(0, 160));
    return { enviado: false, motivo: "error" };
  }
}

/**
 * HITOS QUE OCURREN ANTES DE QUE EXISTA LA CUENTA: el borrador de `/crear` y la compra pagada
 * en `/precios`.
 *
 * No pasan por `informarHitoCapiApi` porque ahí todo cuelga de una organización: el sello, la
 * marca y la identidad. Acá no hay ninguna todavía, así que la idempotencia la da la
 * **referencia del hecho** —el id del borrador, el `commerceOrder` del pago— y la identidad
 * viaja en los extras.
 *
 * La marca va fija en `conversia`: estas dos puertas (el generador y el prepago sin registro)
 * son de Conversia; TuBot no las tiene.
 *
 * Que la referencia sea obligatoria no es burocracia: sin ella el `event_id` de respaldo saldría
 * igual para todos los borradores y Meta uniría los leads de distintas personas en uno solo.
 */
export async function informarHitoSinCuenta(
  queues: Pick<QueueService, "capi">,
  hito: HitoDelEmbudo,
  datos: {
    /** Id del borrador u orden de compra. Obligatoria. */
    referencia: string;
    valorClp?: number | null;
    extras?: ExtrasDelEmbudo;
    ctwaClid?: string | null;
  },
): Promise<{ enviado: boolean; motivo: string }> {
  try {
    const d = decidirSenalDelEmbudo({
      habilitadoPorEnv: getEnv().FUNNEL_CAPI_ENABLED === true,
      brand: "conversia",
      hito,
      yaEnviado: false,
      valorClp: datos.valorClp,
      referencia: datos.referencia,
    });
    if (!d.enviar) return { enviado: false, motivo: d.motivo };
    await queues.capi.add(
      "send",
      {
        // Sin organización: el transporte lo detecta por el hito y no va a buscar ningún dueño.
        organizationId: "",
        source: `funnel:${hito}`,
        occurredAt: new Date().toISOString(),
        value: HITOS_DEL_EMBUDO[hito].conValor ? (datos.valorClp ?? null) : null,
        currency: HITOS_DEL_EMBUDO[hito].conValor ? "CLP" : null,
        ctwaClid: datos.ctwaClid ?? null,
        extras: { ...(datos.extras ?? {}), referencia: datos.referencia },
      },
      { attempts: 5, backoff: { type: "exponential", delay: 5000 } },
    );
    return { enviado: true, motivo: "ok" };
  } catch (e) {
    console.error(`✖ Señal CAPI sin cuenta (${hito} ${datos.referencia}):`, (e as Error).message?.slice(0, 160));
    return { enviado: false, motivo: "error" };
  }
}

/** La compra pagada en `/precios` antes de registrarse (v3 §6.1). */
export async function informarCompraSinCuenta(
  queues: Pick<QueueService, "capi">,
  compra: { commerceOrder: string; amountClp: number; email: string; phone?: string | null; vertical?: string | null; fbc?: string | null; ctwaClid?: string | null },
): Promise<{ enviado: boolean; motivo: string }> {
  return informarHitoSinCuenta(queues, "compra_sin_cuenta", {
    referencia: compra.commerceOrder,
    valorClp: compra.amountClp,
    ctwaClid: compra.ctwaClid,
    extras: {
      tipo: "plan",
      vertical: compra.vertical ?? null,
      email: compra.email,
      phone: compra.phone ?? null,
      fbc: compra.fbc ?? null,
      eventSourceUrl: `${getEnv().WEB_URL_CONVERSIA ?? getEnv().WEB_URL}/precios`,
    },
  });
}
