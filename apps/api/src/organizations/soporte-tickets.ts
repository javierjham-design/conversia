import { getEnv } from "@conversia/config";
import { raiseException, resolveException } from "@conversia/database";
import { sendEmail } from "../common/email";

/**
 * TICKETS DE SOPORTE — lo que comparten el formulario del panel, el escalamiento de Convi y la
 * consola del equipo.
 *
 * Existe porque los tres caminos tenían el mismo par de defectos, cada uno escrito a su manera:
 *
 *  1. **Nadie se enteraba.** El único aviso era un correo a `SUPPORT_NOTIFY_EMAIL`, y con esa
 *     variable vacía —como está en producción— el aviso volvía en silencio. Al dueño se le
 *     prometía un código y un plazo; del otro lado no había ni una alarma.
 *  2. **El código podía no existir.** Eran 4 dígitos (9.000 valores) con un índice único: a
 *     partir de unos cientos de tickets, un choque hacía reventar el `create` con P2002. Y si el
 *     dueño ya tenía un ticket abierto, el código NUEVO que se le leía no se guardaba en ninguna
 *     parte: un código fantasma.
 */

/** Tipo de la excepción en la cola de operación (consola del super admin). */
export const TIPO_EXCEPCION_SOPORTE = "soporte_espera";

/** Mensaje del hilo de un ticket. `agent` = lo escribió Convi al escalar. */
export type MensajeDeTicket = { author: "user" | "team" | "agent"; body: string; at: string };

// ─────────────────────────────── Código del ticket ───────────────────────────────

/**
 * `CV-` + 6 dígitos: 900.000 valores. Sigue siendo algo que se dicta por teléfono sin
 * deletrear, que es para lo que existe el código.
 */
export function generarCodigoDeTicket(azar: () => number = Math.random): string {
  const n = 100000 + Math.floor(Math.min(Math.max(azar(), 0), 0.999999) * 900000);
  return `CV-${n}`;
}

type LectorDeTickets = { supportTicket: { findUnique(args: { where: { code: string }; select: { id: true } }): Promise<unknown> } };

/**
 * Un código que hoy NO está tomado. Se pregunta con el cliente SIN RLS a propósito: el índice
 * único es de toda la tabla, así que un código de OTRA organización también choca, y desde la
 * transacción del tenant ese ticket ajeno es invisible.
 */
export async function reservarCodigoDeTicket(admin: LectorDeTickets, azar: () => number = Math.random, intentos = 8): Promise<string> {
  for (let i = 0; i < intentos; i++) {
    const code = generarCodigoDeTicket(azar);
    const ocupado = await admin.supportTicket.findUnique({ where: { code }, select: { id: true } }).catch(() => null);
    if (!ocupado) return code;
  }
  // Ocho choques seguidos no deberían pasar nunca; si pasan, que no sea el dueño quien lo pague.
  return `CV-${String(Date.now()).slice(-9)}`;
}

/** ¿Este error es el choque del índice único del código? */
export function esChoqueDeCodigo(e: unknown): boolean {
  const err = e as { code?: string; meta?: { target?: unknown } } | null;
  if (err?.code !== "P2002") return false;
  const t = err.meta?.target;
  if (Array.isArray(t)) return t.some((x) => String(x).includes("code"));
  if (typeof t === "string") return t.includes("code");
  return true;
}

/**
 * Corre `crear` con un código libre y, si igual choca (carrera entre dos tickets en el mismo
 * milisegundo), lo REINTENTA ENTERO. Reintentar dentro de la misma transacción no sirve: en
 * Postgres un error de índice único deja la transacción abortada.
 */
export async function conCodigoUnico<T>(admin: LectorDeTickets, crear: (code: string) => Promise<T>, intentos = 3): Promise<T> {
  let ultimo: unknown = null;
  for (let i = 0; i < intentos; i++) {
    const code = await reservarCodigoDeTicket(admin);
    try {
      return await crear(code);
    } catch (e) {
      if (!esChoqueDeCodigo(e)) throw e;
      ultimo = e;
    }
  }
  throw ultimo;
}

// ─────────────────────────────── Lectura del hilo ───────────────────────────────

export function hiloDelTicket(thread: unknown): MensajeDeTicket[] {
  return Array.isArray(thread) ? (thread as MensajeDeTicket[]).filter((m) => m && typeof m.body === "string") : [];
}

/** Lo último que pasó en el ticket: el mensaje más reciente del hilo, o su creación. */
export function ultimaActividad(t: { createdAt: Date | string; thread: unknown }): Date {
  let max = new Date(t.createdAt).getTime();
  for (const m of hiloDelTicket(t.thread)) {
    const at = new Date(m.at).getTime();
    if (Number.isFinite(at) && at > max) max = at;
  }
  return new Date(max);
}

/** ¿Hay alguien esperando que el EQUIPO conteste? Abierto y lo último no lo dijo el equipo. */
export function esperaAlEquipo(t: { status: string; thread: unknown }): boolean {
  if (t.status !== "open") return false;
  const hilo = hiloDelTicket(t.thread);
  return !hilo.length || hilo[hilo.length - 1].author !== "team";
}

/**
 * Orden de la bandeja del equipo: lo que tuvo movimiento más reciente, ARRIBA.
 *
 * Antes se ordenaba por fecha de CREACIÓN: si un dueño volvía a escalar sobre su ticket de la
 * semana pasada, el mensaje nuevo quedaba enterrado debajo de todo lo creado después.
 */
export function ordenarPorActividad<T extends { createdAt: Date | string; thread: unknown }>(tickets: T[]): T[] {
  return [...tickets].sort((a, b) => ultimaActividad(b).getTime() - ultimaActividad(a).getTime());
}

/**
 * Lo que Convi le puede contar al dueño de sus casos. Solo LEE. Va con palabras y no con los
 * estados crudos de la base: «open» no le dice nada a nadie.
 */
export function resumenDeCasos(
  tickets: Array<{ code: string | null; subject: string | null; message: string; status: string; createdAt: Date | string; thread: unknown }>,
): Array<{
  codigo: string | null;
  motivo: string;
  estado: "abierto" | "resuelto";
  abiertoDesde: string;
  ultimaActividad: string;
  esperandoAlEquipo: boolean;
  ultimaRespuestaDelEquipo: { texto: string; cuando: string } | null;
}> {
  return tickets.map((t) => {
    const hilo = hiloDelTicket(t.thread);
    const delEquipo = [...hilo].reverse().find((m) => m.author === "team") ?? null;
    return {
      codigo: t.code,
      motivo: (t.subject ?? t.message ?? "").slice(0, 120),
      estado: t.status === "open" ? "abierto" : "resuelto",
      abiertoDesde: new Date(t.createdAt).toISOString(),
      ultimaActividad: ultimaActividad(t).toISOString(),
      esperandoAlEquipo: esperaAlEquipo(t),
      ultimaRespuestaDelEquipo: delEquipo ? { texto: delEquipo.body.slice(0, 600), cuando: delEquipo.at } : null,
    };
  });
}

// ─────────────────────────────── Avisar al equipo ───────────────────────────────

export interface AvisoDeTicket {
  organizationId: string;
  organizacion?: string | null;
  ticketId: string;
  code: string;
  /** Una línea: qué pasa. Va de título en la cola de excepciones y de asunto en el correo. */
  titulo: string;
  detalle: string;
  severidad: "critical" | "warning";
  de?: { nombre?: string | null; email?: string | null } | null;
  /** Lo que Convi ya revisó (ahorra la primera media hora de ida y vuelta). */
  consultado?: string[];
  origen: "convi" | "formulario";
  url?: string | null;
}

/** Por dónde salió el aviso. Basta UNO en true para que una persona se entere. */
export interface ResultadoDelAviso {
  cola: boolean;
  correo: boolean;
  webhook: boolean;
}

export function equipoAvisado(r: ResultadoDelAviso): boolean {
  return r.cola || r.correo || r.webhook;
}

export interface DependenciasDelAviso {
  levantar: (admin: never, input: Parameters<typeof raiseException>[1]) => Promise<boolean>;
  enviarCorreo: (opts: { to: string; subject: string; html: string; replyTo?: string }) => Promise<boolean>;
  llamarWebhook: (url: string, cuerpo: unknown) => Promise<boolean>;
  destinatario: string;
  webhook: string;
}

function dependenciasReales(): DependenciasDelAviso {
  const env = getEnv();
  return {
    levantar: (admin, input) => raiseException(admin, input),
    enviarCorreo: (opts) => sendEmail(opts),
    llamarWebhook: async (url, cuerpo) => {
      try {
        const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cuerpo) });
        return res.ok;
      } catch {
        return false;
      }
    },
    destinatario: env.SUPPORT_NOTIFY_EMAIL,
    webhook: env.OPS_ALERT_WEBHOOK_URL,
  };
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * Le avisa al equipo de un ticket por TODOS los canales que existan, y dice por cuáles salió.
 *
 * El que existe siempre es la COLA DE EXCEPCIONES de la consola del super admin: vive en la
 * base y no depende de ninguna variable de entorno. El correo y el webhook de operación son
 * extra, para cuando estén configurados. Nunca lanza: un aviso que falla no le puede costar la
 * respuesta al dueño, que ya tiene su código.
 *
 * Lo que sí hace es GRITAR en el log cuando un canal no salió: el defecto de antes no era que el
 * correo fallara, era que fallaba sin que nadie lo supiera.
 */
export async function avisarTicketAlEquipo(
  admin: unknown,
  a: AvisoDeTicket,
  deps: DependenciasDelAviso = dependenciasReales(),
): Promise<ResultadoDelAviso> {
  const r: ResultadoDelAviso = { cola: false, correo: false, webhook: false };
  const quien = `${a.de?.nombre ?? "—"} (${a.de?.email ?? "sin correo"})`;
  const revisado = (a.consultado ?? []).slice(-5);

  try {
    r.cola = await deps.levantar(admin as never, {
      organizationId: a.organizationId,
      type: TIPO_EXCEPCION_SOPORTE,
      severity: a.severidad,
      title: `${a.code} · ${a.titulo}`.slice(0, 200),
      detail: [
        a.origen === "convi" ? "Escaló Convi." : "Lo escribió desde el formulario de soporte del panel.",
        `De: ${quien}.`,
        a.detalle ? `Caso: ${a.detalle.slice(0, 400)}` : "",
        revisado.length ? `Convi ya revisó: ${revisado.join(" · ")}` : "",
        "Responde desde Soporte en la consola: la respuesta le llega a su conversación con Convi.",
      ]
        .filter(Boolean)
        .join(" "),
      // Una por ticket: si vuelve a escalar sobre el mismo caso, no se apila otra igual.
      dedupeKey: a.ticketId,
    });
  } catch (e) {
    console.error(`✖ Soporte: no se pudo levantar la excepción del ticket ${a.code} (${(e as Error).message?.slice(0, 160)})`);
  }

  if (!deps.destinatario) {
    console.error(
      `🚨 Soporte: SUPPORT_NOTIFY_EMAIL está vacío — el ticket ${a.code} (org ${a.organizationId}) NO se avisó por correo; ` +
        `quedó solo en la cola de excepciones de la consola${r.cola ? "" : " (y tampoco se pudo dejar ahí)"}.`,
    );
  } else {
    try {
      r.correo = await deps.enviarCorreo({
        to: deps.destinatario,
        subject: `${a.origen === "convi" ? "🤖 Convi escaló" : "🆘 Soporte"} — ${a.organizacion ?? a.organizationId} (${a.code})`,
        replyTo: a.de?.email ?? undefined,
        html: `<p><b>Organización:</b> ${esc(a.organizacion ?? a.organizationId)}</p>
<p><b>De:</b> ${esc(quien)}</p>
<p><b>Código:</b> ${esc(a.code)} · <b>Motivo:</b> ${esc(a.titulo)}</p>
${a.url ? `<p><b>Página:</b> ${esc(a.url)}</p>` : ""}
<hr/><p style="white-space:pre-wrap">${esc(a.detalle || "—")}</p>
${revisado.length ? `<p><b>Lo que Convi ya revisó:</b></p><ul>${revisado.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : ""}
<p>Responde desde Soporte en la consola: la respuesta le llega al cliente en su conversación con Convi.</p>`,
      });
    } catch {
      r.correo = false;
    }
    if (!r.correo) {
      console.error(`🚨 Soporte: el correo del ticket ${a.code} a SUPPORT_NOTIFY_EMAIL NO salió (¿falta RESEND_API_KEY o el proveedor lo rechazó?).`);
    }
  }

  if (deps.webhook) {
    r.webhook = await deps
      .llamarWebhook(deps.webhook, {
        summary: `Soporte ${a.code}: ${a.titulo}`.slice(0, 200),
        description: `${a.organizacion ?? a.organizationId} — ${quien}. ${a.detalle.slice(0, 400)}`,
        severity: a.severidad,
      })
      .catch(() => false);
  }

  if (!equipoAvisado(r)) {
    console.error(`🚨🚨 Soporte: NADIE fue avisado del ticket ${a.code} (org ${a.organizationId}). El cliente tiene un código y nadie lo está mirando.`);
  }
  return r;
}

/** El equipo ya contestó (o cerró el ticket): la alarma de la cola deja de sonar. */
export async function cerrarAvisoDeTicket(admin: unknown, organizationId: string, ticketId: string, resolucion: string): Promise<void> {
  await resolveException(admin as never, { organizationId, type: TIPO_EXCEPCION_SOPORTE, dedupeKey: ticketId, resolution: resolucion }).catch(() => 0);
}
