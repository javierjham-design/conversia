import { createHash } from "node:crypto";
import { fetchGraphWithProof, getEnv } from "@conversia/config";
import { getAdminPrisma } from "@conversia/database";
import {
  CLAVE_MARKETING_META,
  DIAS_MAXIMOS_EN_LA_COLA_CAPI,
  HITOS_DEL_EMBUDO,
  claveMarketingMetaDeMarca,
  configMarketingMetaDeMarca,
  faltanCredencialesCapi,
  llaveDeLaColaCapi,
  construirEventoDelEmbudo,
  decidirEntregaDelEmbudo,
  esCuentaInterna,
  esHitoSinCuenta,
  idDeEvento,
  puedeEnviarCapi,
  type CapiJob,
  type ExtrasDelEmbudo,
  type HitoDelEmbudo,
  type IdentidadDelEmbudo,
} from "@conversia/types";
import { decryptCredential } from "./credentials";

/**
 * LOS EVENTOS DEL EMBUDO VAN AL CONJUNTO DE DATOS DE LA PLATAFORMA — camino propio (M1).
 *
 * ## El defecto que esto corrige
 *
 * Hasta ahora los jobs `funnel:*` pasaban por `processCapiJob`, que es el camino del CAPI **por
 * tenant**: lee el `metaEventMapping` y resuelve el token **de la organización del job**. Para un
 * evento del embudo esa organización es el cliente que acaba de registrarse, así que pasaba una de
 * dos:
 *
 *  - lo normal, que ese cliente no tenga Meta configurado → el evento se **descartaba** con un
 *    «Meta no está configurado» en SU actividad, y nuestra campaña nunca recibía la conversión;
 *  - o, si el cliente sí tenía su propio CAPI, el evento se iba **a su conjunto de datos**:
 *    nuestra adquisición entrenando la campaña publicitaria de otra persona.
 *
 * Por eso es una función aparte y no una rama: comparten la cola, no el camino. Acá NO se lee
 * ninguna credencial de tenant, y hay una prueba de regresión que lo exige.
 *
 * ## Las cuatro cosas que este archivo cuida
 *
 * **La identidad es la del DUEÑO de la cuenta.** El `contactId` que traía `bot_activo` era el
 * cliente final del cliente —la persona que le escribió por WhatsApp—, así que le mandábamos a
 * Meta el teléfono de un tercero que nunca aceptó nada nuestro, y encima como si fuera el lead.
 *
 * **Dos banderas.** `FUNNEL_CAPI_ENABLED` protege el despliegue y el interruptor del panel le da
 * al dueño un corte que no necesita un deploy. Mandar eventos a Meta es irreversible: entrenan el
 * modelo del conjunto de anuncios y no se pueden borrar.
 *
 * **El registro queda en la actividad de la PLATAFORMA, no del cliente.** Un error de nuestra
 * medición no es un problema del tenant y no tiene por qué aparecer en su pantalla.
 *
 * **Acá no se vuelve a preguntar el sello de idempotencia.** Lo escribe el emisor ANTES de
 * encolar, así que cuando el job llega ya está puesto: consultarlo en este punto daría «ya
 * enviado» para todo y no saldría ni un evento — un apagón total y silencioso. De eso se encarga
 * `decidirEntregaDelEmbudo`, que pregunta solo lo que pudo cambiar desde que se encoló.
 */

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** Los jobs del embudo se reconocen por el prefijo del `source`. */
export const PREFIJO_FUNNEL = "funnel:";

export function esJobDelEmbudo(source: string): boolean {
  return source.startsWith(PREFIJO_FUNNEL);
}

/** El hito que viene en el `source` (`funnel:registro` → `registro`). */
export function hitoDelSource(source: string): HitoDelEmbudo | null {
  const hito = source.slice(PREFIJO_FUNNEL.length);
  return hito in HITOS_DEL_EMBUDO ? (hito as HitoDelEmbudo) : null;
}

/**
 * Deja constancia en la actividad de PLATAFORMA. No usa `withTenant` a propósito: esto no es un
 * evento del tenant, y escribirlo en su actividad le mostraría nuestros errores de marketing.
 */
async function registrar(quien: string, ok: boolean, mensaje: string, payload: Record<string, unknown> = {}) {
  const linea = `• capi-embudo [${quien}] ${ok ? "ok" : "✖"} ${mensaje}`;
  if (ok) console.log(linea);
  else console.error(linea);
  await getAdminPrisma()
    .platformSetting.upsert({
      where: { key: "marketing:meta:ultimo" },
      update: { value: JSON.stringify({ at: new Date().toISOString(), ok, mensaje, ...payload }) },
      create: { key: "marketing:meta:ultimo", value: JSON.stringify({ at: new Date().toISOString(), ok, mensaje, ...payload }) },
    })
    .catch(() => undefined);
}

export type ResultadoDelEmbudo = "enviado" | "pendiente" | "descartado";

/**
 * L2 — deja el evento en la cola PENDIENTE (`capi_outbox`) en vez de perderlo. Idempotente por la llave
 * del evento: el mismo pago nunca queda dos veces; un reintento solo suma el intento y el motivo.
 */
async function encolarPendiente(job: CapiJob, hito: HitoDelEmbudo, brand: string, motivo: string): Promise<void> {
  const x: ExtrasDelEmbudo = job.extras ?? {};
  const eventKey = llaveDeLaColaCapi(hito, x.referencia, job.organizationId);
  await getAdminPrisma().capiOutbox.upsert({
    where: { eventKey },
    create: { eventKey, brand, job: job as object, status: "pending", attempts: 1, lastError: motivo },
    update: { attempts: { increment: 1 }, lastError: motivo },
  });
}

/**
 * Envía UN hito del embudo. Un hito puede valer varios eventos (activar un plan son `Subscribe` y
 * `Purchase`), y cada uno lleva su propio `event_id` porque Meta deduplica por ese campo.
 *
 * L2 — las credenciales son las de la MARCA del evento (`marketing:meta:<marca>`, con la clave vieja de
 * respaldo). Si el evento se mandaría pero faltan las credenciales, o Meta está caído, queda en la cola
 * pendiente y sale después (`reintentarCapiPendientes`). Los interruptores (entorno y panel) siguen
 * siendo cortes: con credenciales cargadas y un interruptor apagado, el evento no se manda ni se encola.
 */
export async function processFunnelCapiJob(job: CapiJob, opts: { desdeLaCola?: boolean } = {}): Promise<ResultadoDelEmbudo> {
  const admin = getAdminPrisma();
  const hito = hitoDelSource(job.source);
  const x: ExtrasDelEmbudo = job.extras ?? {};
  if (!hito) {
    await registrar(job.organizationId || "sin-cuenta", false, `hito desconocido en "${job.source}"`);
    return "descartado";
  }
  // Los hitos sin cuenta (una compra pagada en `/precios` antes de registrarse) no tienen dueño
  // que cargar ni organización contra la que sellar: la identidad viene en los extras.
  const sinCuenta = esHitoSinCuenta(hito);
  const quien = sinCuenta ? `${hito} ${x.referencia ?? "?"}` : job.organizationId;

  // El DUEÑO de la cuenta, que es la identidad del evento. `OrganizationUser` no tiene relación
  // `user` hacia arriba en todos los caminos, así que se resuelve en dos pasos.
  const org = sinCuenta
    ? null
    : await admin.organization
        .findUnique({ where: { id: job.organizationId }, select: { brand: true, country: true, settings: true } })
        .catch(() => null);
  // Sin cuenta la marca va fija: el prepago sin registro se vende en `/precios` y por el bot
  // vendedor, que son de Conversia. TuBot no tiene esa puerta.
  const brand = sinCuenta ? "conversia" : (org?.brand ?? "tubot").toLowerCase();

  const filas = await admin.platformSetting
    .findMany({ where: { key: { in: [claveMarketingMetaDeMarca(brand), CLAVE_MARKETING_META] } } })
    .catch(() => [] as Array<{ key: string; value: unknown }>);
  const config = configMarketingMetaDeMarca(filas, brand);

  const miembro = sinCuenta
    ? null
    : await admin.organizationUser
        .findFirst({ where: { organizationId: job.organizationId, active: true }, orderBy: { createdAt: "asc" }, select: { userId: true } })
        .catch(() => null);
  const dueno = miembro
    ? await admin.user.findUnique({ where: { id: miembro.userId }, select: { id: true, email: true, phone: true } }).catch(() => null)
    : null;

  // La cuenta interna se decide por el correo: en una compra sin cuenta ese correo es el del
  // comprador, que es lo único que hay — y basta para que nuestras compras de prueba no entren.
  const interna = esCuentaInterna({
    isInternal: ((org?.settings as Record<string, unknown> | null) ?? {}).isInternal === true,
    email: (sinCuenta ? x.email : dueno?.email) ?? null,
    dominiosInternos: config.dominiosInternos,
  });
  const base = { brand, hito, esCuentaInterna: interna, valorClp: job.value ?? null };

  // L2 — ¿se mandaría si estuviera todo configurado, y lo único que falta son las credenciales?
  // Entonces espera en la cola: la venta de hoy le sirve a la campaña cuando se carguen.
  if (faltanCredencialesCapi(config)) {
    const valdria = decidirEntregaDelEmbudo({ ...base, habilitadoPorEnv: true, habilitadoPorPanel: true, tieneDataset: true });
    if (valdria.enviar) {
      await encolarPendiente(job, hito, brand, "sin_credenciales");
      await registrar(quien, true, `en la cola pendiente (sin credenciales de ${brand}) · ${hito}`, { hito, motivo: "sin_credenciales" });
      return "pendiente";
    }
  }

  const d = decidirEntregaDelEmbudo({
    ...base,
    habilitadoPorEnv: getEnv().FUNNEL_CAPI_ENABLED === true,
    habilitadoPorPanel: config.enabled,
    tieneDataset: puedeEnviarCapi(config),
  });
  if (!d.enviar) {
    await registrar(quien, true, `no se envía (${d.motivo}) · ${hito}`, { hito, motivo: d.motivo });
    return "descartado";
  }

  const identidad: IdentidadDelEmbudo = {
    email: (sinCuenta ? x.email : dueno?.email) ?? null,
    phone: (sinCuenta ? x.phone : (dueno?.phone ?? job.contactPhone)) ?? null,
    // `external_id` = sha256 del userId: es lo que une al mismo dueño entre eventos sin mandar
    // su id en claro. En una compra sin cuenta todavía no hay userId, y poner el sha del correo
    // acá sería un identificador DISTINTO del que llevarán sus eventos cuando se registre: dos
    // personas para Meta en lugar de una. Mejor sin él; el correo y el `fbc` hacen la unión.
    externalId: !sinCuenta && dueno?.id ? sha256(dueno.id) : null,
    fbc: x.fbc ?? null,
    fbp: x.fbp ?? null,
    clientIp: x.clientIp ?? null,
    clientUserAgent: x.clientUserAgent ?? null,
    country: (org?.country ?? "CL").toLowerCase(),
  };

  const token = config.tokenCipher ? safeDecrypt(config.tokenCipher) : null;
  if (!token) {
    // Un token que no se descifra es una credencial que falta: el evento espera, no se pierde.
    await encolarPendiente(job, hito, brand, "token_ilegible");
    await registrar(quien, false, "el token CAPI de la plataforma no se pudo descifrar: el evento queda en la cola", { hito });
    return "pendiente";
  }

  const eventos = HITOS_DEL_EMBUDO[hito].eventos.map((eventName) =>
    construirEventoDelEmbudo({
      eventName,
      eventId: idDeEvento({
        eventName,
        eventIdDelNavegador: x.eventId ?? null,
        referencia: x.referencia ?? null,
        organizationId: job.organizationId,
        hito,
        occurredAt: new Date(job.occurredAt),
      }),
      occurredAt: new Date(job.occurredAt),
      identidad,
      contexto: {
        vertical: x.vertical ?? null,
        valorClp: HITOS_DEL_EMBUDO[hito].conValor ? (job.value ?? null) : null,
        tipo: x.tipo ?? null,
        eventSourceUrl: x.eventSourceUrl ?? null,
      },
      sha256,
    }),
  );

  const body: Record<string, unknown> = { data: eventos };
  // El código de prueba SOLO en los envíos marcados como prueba: puesto siempre, los eventos
  // reales no llegarían al conjunto de datos y la campaña se quedaría sin señal.
  if (job.test && config.testEventCode) body.test_event_code = config.testEventCode;

  try {
    const url = `https://graph.facebook.com/${getEnv().META_GRAPH_VERSION}/${config.datasetId}/events?access_token=${encodeURIComponent(token)}`;
    const res = await fetchGraphWithProof(url, token, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) {
      // 429 o 5xx: Meta no pudo; el evento espera. Un 4xx es un rechazo del evento en sí (dato
      // inválido, permiso): reintentarlo daría lo mismo.
      if (res.status === 429 || res.status >= 500) {
        await encolarPendiente(job, hito, brand, `meta_${res.status}`);
        await registrar(quien, false, `Meta no respondió (${res.status}): el evento queda en la cola · ${hito}`, { hito });
        return "pendiente";
      }
      await registrar(quien, false, `Meta rechazó: ${json?.error?.message ?? res.status}`, { hito });
      return "descartado";
    }
    await registrar(
      quien,
      true,
      `${hito} → ${HITOS_DEL_EMBUDO[hito].eventos.join(" + ")}${job.test ? " (prueba)" : ""}${opts.desdeLaCola ? " (desde la cola)" : ""} · aceptados: ${json?.events_received ?? eventos.length}`,
      { hito, eventos: HITOS_DEL_EMBUDO[hito].eventos },
    );
    return "enviado";
  } catch (err) {
    await encolarPendiente(job, hito, brand, "red").catch(() => undefined);
    await registrar(quien, false, `error de red hacia Meta: ${(err as Error).message.slice(0, 160)} — el evento queda en la cola`, { hito });
    return "pendiente";
  }
}

/**
 * L2 — VACÍA LA COLA PENDIENTE: cada 10 minutos, los eventos que esperaban credenciales o a Meta se
 * vuelven a intentar por el mismo camino (las mismas decisiones, el mismo `event_id`). Lo que lleva más
 * de 7 días vence: Meta ya no lo aceptaría. Devuelve cuántos salieron.
 */
export async function reintentarCapiPendientes(ahora: Date = new Date(), lote = 100): Promise<{ enviados: number; siguenPendientes: number; vencidos: number; descartados: number }> {
  const admin = getAdminPrisma();
  const limite = new Date(ahora.getTime() - DIAS_MAXIMOS_EN_LA_COLA_CAPI * 24 * 3600_000);
  const vencidos = await admin.capiOutbox.updateMany({
    where: { status: "pending", createdAt: { lt: limite } },
    data: { status: "expired", lastError: "vencido: más de 7 días en la cola" },
  });
  // Una fila TOMADA hace más de 10 min es de una pasada que se cayó a mitad: vuelve a la cola.
  await admin.capiOutbox.updateMany({
    where: { status: "sending", claimedAt: { lt: new Date(ahora.getTime() - 10 * 60_000) } },
    data: { status: "pending" },
  });
  const filas = await admin.capiOutbox.findMany({ where: { status: "pending" }, orderBy: { createdAt: "asc" }, take: lote });
  const r = { enviados: 0, siguenPendientes: 0, vencidos: vencidos.count, descartados: 0 };
  for (const f of filas) {
    // Se TOMA la fila antes de mandarla: dos pasadas a la vez (dos réplicas, o el intervalo y una
    // corrida a mano) mandarían el mismo Purchase dos veces y la cuenta de «enviados» saldría doble.
    const tomada = await admin.capiOutbox.updateMany({ where: { id: f.id, status: "pending" }, data: { status: "sending", claimedAt: new Date(), attempts: { increment: 1 } } });
    if (!tomada.count) continue;
    const resultado = await processFunnelCapiJob(f.job as unknown as CapiJob, { desdeLaCola: true }).catch(() => "pendiente" as const);
    if (resultado === "enviado") {
      await admin.capiOutbox.update({ where: { id: f.id }, data: { status: "sent", sentAt: new Date() } });
      r.enviados++;
    } else if (resultado === "descartado") {
      // Ya no se manda (cuenta interna, interruptor apagado con credenciales, rechazo de Meta).
      await admin.capiOutbox.update({ where: { id: f.id }, data: { status: "expired", lastError: "descartado al reintentar" } });
      r.descartados++;
    } else {
      await admin.capiOutbox.updateMany({ where: { id: f.id, status: "sending" }, data: { status: "pending" } });
      r.siguenPendientes++;
    }
  }
  return r;
}

export function startCapiPendientes(): () => void {
  const correr = () =>
    void reintentarCapiPendientes()
      .then((r) => {
        if (r.enviados || r.vencidos) console.log(`📮 cola CAPI: ${r.enviados} enviados · ${r.siguenPendientes} siguen pendientes · ${r.vencidos} vencidos`);
      })
      .catch((e) => console.error("cola CAPI:", (e as Error).message));
  const cada = setInterval(correr, 10 * 60_000);
  cada.unref?.();
  return () => clearInterval(cada);
}

/** Descifra sin tumbar el job: un token mal guardado es un problema de configuración. */
function safeDecrypt(cipher: string): string | null {
  try {
    const t = decryptCredential(cipher).trim();
    return t.length > 0 ? t : null;
  } catch {
    return null;
  }
}
