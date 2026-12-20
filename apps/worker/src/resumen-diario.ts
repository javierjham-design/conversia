import type IORedis from "ioredis";
import { getEnv } from "@conversia/config";
import { getAdminPrisma } from "@conversia/database";
import { enviarCorreoHtml } from "./ops-alert";

/**
 * VIGILANTE V5 (ADR-26) — RESUMEN DIARIO, 08:00 hora de Chile, a `OPS_ALERT_EMAIL`.
 *
 * Lo que el dueño lee con el café, en el celular: si la plataforma pasó bien la noche, los incidentes
 * (los críticos primero), lo que se corrigió solo, la nota de calidad de cada bot, las 5 peores
 * respuestas con su conversación y la sugerencia del juez, y lo que espera a una persona. Un día sin
 * incidentes lo DICE: un resumen vacío o que no llega no se distingue de uno que se rompió.
 *
 * Una vez por día (marca en Redis con la fecha de Chile); si el worker estaba caído a las 08:00, sale
 * en cuanto vuelve, ese mismo día.
 */
export const TZ = "America/Santiago";

export interface DatosDelResumen {
  fecha: string; // "viernes 19 de diciembre"
  desde: Date;
  hasta: Date;
  salud: { api5xx: number; jobsFallidos: number; entrantes: number; respondidosBot: number; horasConDatos: number };
  incidentes: Array<{ severity: string; title: string; orgName: string | null; createdAt: Date; status: string }>;
  autocorreccion: { modo: "actuando" | "en_seco" | null; hechas: number; enSeco: number; resueltas: number; escaladas: number; acciones: Array<{ rule: string; target: string; result: string; resolved: boolean | null }> };
  calidad: Array<{ orgName: string; promedio: number; juicios: number }>;
  peores: Array<{ id: string; orgName: string; score: number; flags: string[]; motivo: string; sugerencia: string | null; turnos: Array<{ rol: string; texto: string }>; respuesta: string }>;
  pendientes: { critical: number; warning: number; info: number; criticas: Array<{ title: string; orgName: string | null }> };
  canarios: { ok: number; corridos: number; fallan: string[] } | null;
  bateria: { ok: boolean; texto: string } | null;
  urlVigilante: string;
}

const esc = (t: string) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const hora = (d: Date) => new Intl.DateTimeFormat("es-CL", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
const RANGO: Record<string, number> = { critical: 0, warning: 1, info: 2 };
/** «1 vez» / «3 veces»: concordancia de número. PURA. */
const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`;
const NOMBRE_REGLA: Record<string, string> = {
  servicio_atrasado: "servicio atrás de main",
  worker_sin_latido: "worker sin latido",
  job_transitorio: "job con error transitorio",
  turno_sin_responder: "turno sin responder",
  token_caido: "token caído",
  ia_degradada: "IA degradada",
  cola_atascada: "cola atascada",
};

/** Arma el correo. PURA. Los incidentes críticos van PRIMERO; un día sin incidentes lo dice. */
export function armarResumen(d: DatosDelResumen): { asunto: string; html: string; texto: string } {
  const criticos = d.incidentes.filter((i) => i.severity === "critical");
  const incidentes = [...d.incidentes].sort((a, b) => (RANGO[a.severity] ?? 3) - (RANGO[b.severity] ?? 3) || b.createdAt.getTime() - a.createdAt.getTime());
  const asunto = criticos.length
    ? `🚨 Vigilante: ${plural(criticos.length, "incidente crítico", "incidentes críticos")} en 24 h · ${d.fecha}`
    : d.incidentes.length
      ? `⚠️ Vigilante: ${plural(d.incidentes.length, "aviso", "avisos")} en 24 h, ninguno crítico · ${d.fecha}`
      : `✅ Vigilante: sin incidentes en 24 h · ${d.fecha}`;

  const lineas: string[] = [];
  const h: string[] = [];
  const seccion = (titulo: string) => {
    lineas.push("", titulo.toUpperCase());
    h.push(`<h3 style="margin:22px 0 8px;font-size:15px">${esc(titulo)}</h3>`);
  };
  const parrafo = (t: string) => {
    lineas.push(t);
    h.push(`<p style="margin:4px 0;font-size:14px;line-height:1.45">${esc(t)}</p>`);
  };

  h.push(`<div style="font-family:system-ui,-apple-system,Arial;max-width:560px;color:#0f172a;padding:4px">`);
  h.push(`<h2 style="margin:0 0 4px;font-size:18px">Vigilante de Conversia</h2>`);
  h.push(`<p style="margin:0 0 12px;color:#64748b;font-size:13px">${esc(d.fecha)} · últimas 24 horas</p>`);
  lineas.push(`Vigilante de Conversia — ${d.fecha} (últimas 24 horas)`);

  seccion("Incidentes");
  if (!incidentes.length) parrafo("No hubo incidentes en las últimas 24 horas.");
  else for (const i of incidentes.slice(0, 15)) parrafo(`${i.severity === "critical" ? "🚨" : i.severity === "warning" ? "⚠️" : "ℹ️"} ${hora(i.createdAt)} · ${i.title}${i.orgName ? ` (${i.orgName})` : ""}${i.status === "resolved" ? " — ya resuelto" : ""}`);
  if (incidentes.length > 15) parrafo(`…y ${incidentes.length - 15} más en la cola de excepciones.`);

  seccion("Salud de la plataforma");
  parrafo(`${d.salud.entrantes} mensajes entrantes y ${d.salud.respondidosBot} respuestas del bot.`);
  parrafo(d.salud.api5xx || d.salud.jobsFallidos ? `${d.salud.api5xx} errores 5xx de la API y ${d.salud.jobsFallidos} trabajos que fallaron del todo.` : "Ningún error 5xx de la API ni trabajos fallidos.");
  if (d.salud.horasConDatos < 20) parrafo(`Ojo: solo ${d.salud.horasConDatos} de 24 horas tienen métricas (el worker pudo estar caído).`);
  if (d.canarios) {
    parrafo(
      d.canarios.corridos === 0
        ? "Canario por tenant: su última pasada no revisó a ningún tenant (¿tope diario de IA del vigilante?)."
        : d.canarios.fallan.length
          ? `Canario por tenant: ${d.canarios.ok} de ${d.canarios.corridos} responden bien; fallan: ${d.canarios.fallan.join(", ")}.`
          : `Canario por tenant: los ${d.canarios.corridos} responden bien.`,
    );
  }
  if (d.bateria) parrafo(`Bot vendedor: ${d.bateria.texto}`);

  seccion("Lo que se corrigió solo");
  const a = d.autocorreccion;
  if (a.modo === "en_seco") parrafo(`La autocorrección está EN SECO: anota lo que haría sin hacerlo. ${a.enSeco ? `Habría actuado ${plural(a.enSeco, "vez", "veces")}.` : "No habría tenido que actuar."}`);
  else if (!a.hechas) parrafo("No hizo falta corregir nada.");
  else parrafo(`${plural(a.hechas, "acción automática", "acciones automáticas")}: ${plural(a.resueltas, "resolvió", "resolvieron")}${a.escaladas ? `, ${plural(a.escaladas, "no resolvió y se escaló", "no resolvieron y se escalaron")}` : ""}.`);
  const porRegla = new Map<string, number>();
  for (const x of a.acciones.filter((x) => x.result === "hecho" || x.result === "en_seco")) porRegla.set(x.rule, (porRegla.get(x.rule) ?? 0) + 1);
  for (const [regla, n] of porRegla) parrafo(`· ${NOMBRE_REGLA[regla] ?? regla}: ${n}`);

  seccion("Calidad de los bots");
  if (!d.calidad.length) parrafo("No hubo respuestas juzgadas en las últimas 24 horas.");
  else for (const c of d.calidad.slice(0, 10)) parrafo(`${c.promedio < 70 ? "🔴" : c.promedio < 80 ? "🟡" : "🟢"} ${c.orgName}: ${c.promedio}/100 (${c.juicios} respuestas)`);

  if (d.peores.length) {
    seccion("Las 5 peores respuestas");
    for (const p of d.peores.slice(0, 5)) {
      parrafo(`${p.orgName} · ${p.score}/100 · ${p.flags.join(", ") || "sin banderas"}`);
      for (const t of p.turnos.slice(-3)) parrafo(`   ${t.rol}: ${t.texto.slice(0, 160)}`);
      parrafo(`   Bot: ${p.respuesta.slice(0, 220) || "(vacía)"}`);
      parrafo(`   Por qué: ${p.motivo}`);
      if (p.sugerencia) parrafo(`   Sugerencia: ${p.sugerencia}`);
      lineas.push(`   Ver: ${d.urlVigilante}/revision/${p.id}`);
      h.push(`<p style="margin:2px 0 10px;font-size:13px"><a href="${esc(`${d.urlVigilante}/revision/${p.id}`)}">Ver la conversación</a></p>`);
    }
    parrafo("El vigilante no cambia ningún agente: si hay que corregir, es desde su ficha.");
  }

  seccion("Esperan a una persona");
  const pe = d.pendientes;
  if (!pe.critical && !pe.warning && !pe.info) parrafo("Nada pendiente en la cola de excepciones.");
  else {
    parrafo(`Abiertas: ${plural(pe.critical, "crítica", "críticas")} · ${plural(pe.warning, "aviso", "avisos")} · ${plural(pe.info, "informativa", "informativas")}.`);
    for (const c of pe.criticas.slice(0, 5)) parrafo(`🚨 ${c.title}${c.orgName ? ` (${c.orgName})` : ""}`);
  }

  lineas.push("", `Todo en una sola vista: ${d.urlVigilante}`);
  h.push(`<p style="margin:22px 0 0;font-size:14px"><a href="${esc(d.urlVigilante)}">Abrir el vigilante</a></p>`);
  h.push(`<p style="margin:16px 0 0;color:#94a3b8;font-size:11px">Resumen automático diario de las 08:00. Los incidentes críticos además llegan en el momento.</p></div>`);
  return { asunto, html: h.join(""), texto: lineas.join("\n").trim() };
}

/** Fecha de Chile (YYYY-MM-DD) y hora local. PURA. */
export function enChile(ahora: Date): { fecha: string; hora: number; legible: string } {
  const partes = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }).formatToParts(ahora).map((p) => [p.type, p.value]));
  const legible = new Intl.DateTimeFormat("es-CL", { timeZone: TZ, weekday: "long", day: "numeric", month: "long" }).format(ahora);
  return { fecha: `${partes.year}-${partes.month}-${partes.day}`, hora: Number(partes.hour), legible };
}

/** ¿Toca mandar el resumen? A partir de las 08:00 de Chile, si hoy todavía no salió. PURA. */
export function tocaResumen(ahora: Date, yaEnviado: boolean): boolean {
  return !yaEnviado && enChile(ahora).hora >= 8;
}

/** Junta los datos de las últimas 24 h (cliente admin: el resumen es de toda la plataforma). */
export async function reunirDatos(redis: IORedis, ahora = new Date()): Promise<DatosDelResumen> {
  const admin = getAdminPrisma();
  const desde = new Date(ahora.getTime() - 24 * 3_600_000);
  const [plataforma, excepciones, acciones, juicios, abiertas, canariosRaw, bateriaRaw, autoRaw] = await Promise.all([
    admin.opsMetricHourly.findMany({ where: { organizationId: null, hour: { gte: desde } } }),
    admin.platformException.findMany({ where: { createdAt: { gte: desde } }, orderBy: { createdAt: "desc" }, take: 200 }),
    admin.opsAction.findMany({ where: { startedAt: { gte: desde } }, select: { rule: true, target: true, result: true, resolved: true, escalatedAt: true } }),
    admin.botQualityReview.findMany({ where: { createdAt: { gte: desde } }, select: { id: true, organizationId: true, conversationId: true, messageId: true, score: true, flags: true, motivo: true, sugerencia: true } }),
    admin.platformException.findMany({ where: { status: { in: ["open", "assigned"] } }, select: { severity: true, title: true, organizationId: true }, take: 500 }),
    redis.get("conversia:vigilante:canarios:ultima").catch(() => null),
    redis.get("conversia:vigilante:bateria").catch(() => null),
    redis.get("conversia:selfheal:ultima").catch(() => null),
  ]);
  const orgIds = [...new Set([...excepciones.map((e) => e.organizationId), ...juicios.map((j) => j.organizationId), ...abiertas.map((a) => a.organizationId)])];
  const orgs = await admin.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } });
  const nombre = new Map(orgs.map((o) => [o.id, o.name]));

  const porOrg = new Map<string, { s: number; n: number }>();
  for (const j of juicios) {
    const t = porOrg.get(j.organizationId) ?? { s: 0, n: 0 };
    t.s += j.score;
    t.n++;
    porOrg.set(j.organizationId, t);
  }
  const peores = [...juicios].sort((a, b) => a.score - b.score).slice(0, 5).filter((j) => j.score < 100);
  const conTranscript = await Promise.all(
    peores.map(async (j) => {
      const m = await admin.message.findUnique({ where: { id: j.messageId }, select: { body: true, createdAt: true } });
      const previos = m
        ? await admin.message.findMany({ where: { conversationId: j.conversationId, organizationId: j.organizationId, visibility: "PUBLIC", createdAt: { lt: m.createdAt } }, orderBy: { createdAt: "desc" }, take: 3, select: { direction: true, authorType: true, body: true } })
        : [];
      return {
        id: j.id,
        orgName: nombre.get(j.organizationId) ?? j.organizationId,
        score: j.score,
        flags: j.flags,
        motivo: j.motivo,
        sugerencia: j.sugerencia,
        turnos: previos.reverse().map((p) => ({ rol: p.direction === "INBOUND" ? "Cliente" : p.authorType === "AGENT" ? "Bot" : "Equipo", texto: p.body ?? "" })),
        respuesta: m?.body ?? "",
      };
    }),
  );
  const auto = autoRaw ? (JSON.parse(autoRaw) as { autofix?: boolean }) : null;
  const canarios = canariosRaw ? (JSON.parse(canariosRaw) as { ok: number; corridos: number; fallan: Array<{ nombre: string }> }) : null;
  const bateria = bateriaRaw ? (JSON.parse(bateriaRaw) as { ok: boolean; sinVendedor?: boolean; escenarios?: Array<{ nombre: string; ok: boolean }> }) : null;
  const env = getEnv();
  return {
    fecha: enChile(ahora).legible,
    desde,
    hasta: ahora,
    salud: {
      api5xx: plataforma.reduce((s, f) => s + f.api5xx, 0),
      jobsFallidos: plataforma.reduce((s, f) => s + f.jobsFailed, 0),
      entrantes: plataforma.reduce((s, f) => s + f.inbound, 0),
      respondidosBot: plataforma.reduce((s, f) => s + f.botReplied, 0),
      horasConDatos: plataforma.length,
    },
    incidentes: excepciones.map((e) => ({ severity: e.severity, title: e.title, orgName: nombre.get(e.organizationId) ?? null, createdAt: e.createdAt, status: e.status })),
    autocorreccion: {
      modo: auto ? (auto.autofix ? "actuando" : "en_seco") : null,
      hechas: acciones.filter((x) => x.result === "hecho").length,
      enSeco: acciones.filter((x) => x.result === "en_seco").length,
      resueltas: acciones.filter((x) => x.resolved === true).length,
      escaladas: acciones.filter((x) => x.escalatedAt).length,
      acciones: acciones.map((x) => ({ rule: x.rule, target: x.target, result: x.result, resolved: x.resolved })),
    },
    calidad: [...porOrg.entries()].map(([org, t]) => ({ orgName: nombre.get(org) ?? org, promedio: Math.round((t.s / t.n) * 10) / 10, juicios: t.n })).sort((a, b) => a.promedio - b.promedio),
    peores: conTranscript,
    pendientes: {
      critical: abiertas.filter((x) => x.severity === "critical").length,
      warning: abiertas.filter((x) => x.severity === "warning").length,
      info: abiertas.filter((x) => x.severity === "info").length,
      criticas: abiertas.filter((x) => x.severity === "critical").map((x) => ({ title: x.title, orgName: nombre.get(x.organizationId) ?? null })),
    },
    canarios: canarios ? { ok: canarios.ok, corridos: canarios.corridos, fallan: canarios.fallan.map((f) => f.nombre) } : null,
    bateria: bateria && !bateria.sinVendedor ? { ok: bateria.ok, texto: bateria.ok ? "pasa la batería." : `falla: ${(bateria.escenarios ?? []).filter((e) => !e.ok).map((e) => e.nombre.toLowerCase()).join(", ")}.` } : null,
    urlVigilante: `${(env.WEB_URL_CONVERSIA ?? env.WEB_URL).replace(/\/$/, "")}/admin/vigilante`,
  };
}

const MARCA = (fecha: string) => `conversia:vigilante:resumen:${fecha}`;

/** Manda el resumen si toca. `forzar` lo manda igual (para probarlo). Devuelve si salió. */
export async function runResumenDiario(redis: IORedis, opts: { ahora?: Date; forzar?: boolean } = {}): Promise<{ enviado: boolean; asunto?: string; motivo?: string }> {
  const ahora = opts.ahora ?? new Date();
  const { fecha } = enChile(ahora);
  const destino = getEnv().OPS_ALERT_EMAIL;
  if (!opts.forzar) {
    const ya = await redis.exists(MARCA(fecha)).catch(() => 1);
    if (!tocaResumen(ahora, ya === 1)) return { enviado: false, motivo: "no toca" };
  }
  if (!destino) {
    console.error("🚨 Resumen diario del vigilante SIN destinatario: falta OPS_ALERT_EMAIL en el worker.");
    return { enviado: false, motivo: "sin OPS_ALERT_EMAIL" };
  }
  // La marca ANTES de mandar (NX): dos réplicas no mandan dos correos.
  if (!opts.forzar && (await redis.set(MARCA(fecha), "1", "EX", 2 * 86_400, "NX").catch(() => null)) === null) return { enviado: false, motivo: "ya salió" };
  const { asunto, html } = armarResumen(await reunirDatos(redis, ahora));
  const ok = await enviarCorreoHtml(destino, asunto, html);
  if (!ok && !opts.forzar) await redis.del(MARCA(fecha)).catch(() => undefined); // que lo reintente la próxima pasada
  await redis.set("conversia:vigilante:resumen:ultimo", JSON.stringify({ ts: Date.now(), asunto, ok }), "EX", 7 * 86_400).catch(() => undefined);
  return { enviado: ok, asunto };
}

export function startResumenDiario(redis: IORedis): () => void {
  const correr = () => void runResumenDiario(redis).catch((e) => console.error("resumen diario:", (e as Error).message));
  const cada = setInterval(correr, 5 * 60_000);
  cada.unref?.();
  const primera = setTimeout(correr, 3 * 60_000);
  primera.unref?.();
  return () => {
    clearInterval(cada);
    clearTimeout(primera);
  };
}
