import IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { getAdminPrisma, raiseException } from "@conversia/database";

/**
 * L4 (19-dic-2026) — EL TOPE DIARIO DE IA AVISA ANTES DE CORTAR.
 *
 * El tope por tenant (`AI_DAILY_TOKEN_BUDGET_PER_ORG`, override del plan o del tenant) cortaba la IA
 * sin aviso previo: el dueño se enteraba cuando sus clientes ya estaban esperando. Ahora:
 *   - al 80 %: `ai.budget_warning` al dueño + excepción de plataforma `tope_ia_tenant` (aviso);
 *   - al 100 %: `ai.budget_reached` al dueño + la misma excepción en crítica; el cliente final recibe
 *     una frase de cortesía en vez de silencio, y la conversación queda marcada para que el scan de
 *     sin-responder la siga vigilando hasta que alguien la atienda de verdad.
 * Cada umbral avisa UNA vez por día del tenant (en su zona horaria), aunque haya varias réplicas.
 */

export const UMBRAL_DE_AVISO = 0.8;
/** Lo que lee el cliente final cuando el tope cortó la IA (texto del encargo L4). */
export const FRASE_ALTA_DEMANDA = "¡Hola! Estamos con alta demanda en este momento; te escribimos en breve. 🙌";
/** Marca del mensaje de cortesía y de la conversación que espera a una persona por el tope. */
export const CORTESIA_TOPE_IA = "tope_ia";

export type NivelDelTope = "normal" | "aviso" | "alcanzado";

/** En qué punto del tope diario está el tenant. Tope 0 (o negativo) = ilimitado. PURA. */
export function nivelDelTopeDiario(gastado: number, tope: number): NivelDelTope {
  if (!(tope > 0)) return "normal";
  if (gastado >= tope) return "alcanzado";
  if (gastado >= tope * UMBRAL_DE_AVISO) return "aviso";
  return "normal";
}

/** La fecha de HOY en la zona del tenant (AAAA-MM-DD): el tope se reinicia a su medianoche. PURA. */
export function diaDelTenant(ahora: Date, zona: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: zona, year: "numeric", month: "2-digit", day: "2-digit" }).format(ahora);
  } catch {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit" }).format(ahora);
  }
}

export const claveDelAvisoDeTope = (organizationId: string, nivel: Exclude<NivelDelTope, "normal">, dia: string) =>
  `conversia:ia-tope:${nivel}:${organizationId}:${dia}`;

const miles = (n: number) => Math.round(n).toLocaleString("es-CL");

export interface DepsDelAvisoDeTope {
  /** SET NX con vencimiento: true solo para el PRIMERO que marca (una réplica, una vez). */
  marcarUnaVez(clave: string, ttlSeg: number): Promise<boolean>;
  notificar(evento: { eventKey: "ai.budget_warning" | "ai.budget_reached"; organizationId: string; data: Record<string, string | number> }): Promise<void>;
  excepcion(e: { organizationId: string; type: "tope_ia_tenant"; severity: "warning" | "critical"; title: string; detail: string; dedupeKey: string }): Promise<void>;
}

/**
 * Avisa el umbral si es la primera vez en el día del tenant. Devuelve si avisó. Un salto de menos del
 * 80 % a más del 100 % en un solo turno avisa solo el 100 %: el aviso previo ya no sirve de nada.
 */
export async function avisarTopeDiario(
  deps: DepsDelAvisoDeTope,
  p: { organizationId: string; nivel: NivelDelTope; gastado: number; tope: number; dia: string },
): Promise<boolean> {
  if (p.nivel === "normal") return false;
  const primero = await deps.marcarUnaVez(claveDelAvisoDeTope(p.organizationId, p.nivel, p.dia), 36 * 3600);
  if (!primero) return false;
  const pct = Math.min(100, Math.floor((p.gastado / p.tope) * 100));
  const datos = { pct, usados: miles(p.gastado), tope: miles(p.tope) };
  if (p.nivel === "aviso") {
    await deps.notificar({ eventKey: "ai.budget_warning", organizationId: p.organizationId, data: datos });
    await deps.excepcion({
      organizationId: p.organizationId,
      type: "tope_ia_tenant",
      severity: "warning",
      title: `Tope diario de IA al ${pct} %`,
      detail: `Lleva ${datos.usados} de ${datos.tope} tokens de IA hoy. Al llegar al 100 % el bot deja de responder con IA hasta la medianoche del tenant: si el día viene cargado, subir el tope (ajustes del tenant).`,
      dedupeKey: `${p.dia}:aviso`,
    });
  } else {
    await deps.notificar({ eventKey: "ai.budget_reached", organizationId: p.organizationId, data: datos });
    await deps.excepcion({
      organizationId: p.organizationId,
      type: "tope_ia_tenant",
      severity: "critical",
      title: "Tope diario de IA alcanzado: el bot dejó de responder con IA",
      detail: `Usó ${datos.usados} tokens de ${datos.tope}. Hasta la medianoche del tenant, sus clientes reciben una frase de cortesía y sus conversaciones pasan a una persona. Subir el tope las devuelve a la IA desde el próximo mensaje.`,
      dedupeKey: `${p.dia}:alcanzado`,
    });
  }
  return true;
}

let conexion: IORedis | undefined;
/** Las dependencias reales: Redis del worker, la cola de notificaciones y la cola de excepciones. */
export function depsDelAvisoDeTope(): DepsDelAvisoDeTope {
  return {
    async marcarUnaVez(clave, ttlSeg) {
      conexion ??= new IORedis(getEnv().REDIS_URL, { maxRetriesPerRequest: 1 });
      return (await conexion.set(clave, "1", "EX", ttlSeg, "NX")) === "OK";
    },
    async notificar(evento) {
      const { enqueueNotification } = await import("./notifications/queue.js");
      await enqueueNotification(evento);
    },
    async excepcion(e) {
      await raiseException(getAdminPrisma(), e);
    },
  };
}

/**
 * ¿El scan de sin-responder tiene que alertar por esta conversación? La regla de siempre: IA
 * encendida y el último mensaje es del cliente. Y la de L4: si la conversación espera a una persona
 * por el tope, alerta aunque la IA esté apagada y aunque lo último haya sido la frase de cortesía,
 * hasta que alguien responda de verdad. La marca vale 24 h: el tope se reinicia a la medianoche del
 * tenant, y una marca vieja no puede seguir alertando por una conversación que ya atiende una
 * persona. PURA.
 */
export function debeAlertarSinResponder(
  c: { aiEnabled: boolean; meta: unknown; ultimo: { direction: string; payload: unknown } | null },
  ahora: Date = new Date(),
): boolean {
  if (!c.ultimo) return false;
  const marca = (c.meta as { esperaHumana?: { motivo?: string; desde?: string } } | null)?.esperaHumana;
  const desde = marca?.desde ? Date.parse(marca.desde) : NaN;
  const espera = marca?.motivo === CORTESIA_TOPE_IA && Number.isFinite(desde) && ahora.getTime() - desde < 24 * 3600_000;
  if (c.ultimo.direction === "INBOUND") return c.aiEnabled || espera;
  const esCortesia = (c.ultimo.payload as { cortesia?: string } | null)?.cortesia === CORTESIA_TOPE_IA;
  return espera && esCortesia;
}
