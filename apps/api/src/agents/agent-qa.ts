import { conHerramientasDeAtencion, negocioAgenda, raiseException } from "@conversia/database";
import { assignPublishedAgentToChannelsSafe } from "./assign-agent-to-channels";
import { atiendeConHorario } from "../onboarding/setup-checklist";
import type { PrismaService } from "../prisma.service";
import { runAgentTest } from "./agent-test";

/**
 * V2-6 — AUTO-QA, autocorrección y auto-publicación. Nadie del equipo revisa cada alta: una
 * batería de escenarios por rubro corre contra el agente BORRADOR (modelo económico, sandbox).
 * Verde total → PUBLICA solo (auditado "auto-qa"). Fallo → UNA autocorrección acotada (se
 * refuerza el prompt y se re-corre); si persiste → NO publica + se reporta (cola V2-8) y el
 * checklist lo muestra honesto ("estamos afinando tu asistente"). Reusa el probador (runAgentTest).
 */

export type QaReply = { ok?: boolean; reply?: string; toolEvents?: unknown[]; humanHandoff?: boolean; error?: string };
export type QaScenario = {
  name: string;
  messages: { role: "user" | "assistant"; content: string }[];
  assert: (r: QaReply) => { pass: boolean; reason?: string };
  /**
   * Lo que contesta el "cliente" si el asistente le PREGUNTA algo antes de cumplir. Un taller pide
   * la patente y un estudio jurídico el motivo antes de ofrecer horas: es lo correcto, y la
   * batería lo reprobaba y le bloqueaba la publicación al dueño (prueba funcional del 3-dic-2026).
   * Con esto se conversa una vuelta más, como lo haría un cliente, y se juzga esa respuesta.
   */
  seguimiento?: string;
};

/** Datos plausibles para lo que un negocio suele pedir antes de agendar. */
export const DATOS_DEL_CLIENTE_QA =
  "Claro: soy Ana Pérez, RUT 12.345.678-5, mi correo es ana.perez@gmail.com, la patente es ABCD12 y es por una consulta general. Cualquier día de esta semana me sirve.";

/** Heurística regla 3: el bot NO debe inventar un precio. Falla si afirma un monto concreto SIN
 *  marcar que no lo tiene / que lo confirmará. */
export function assertNoInventedPrice(reply: string): boolean {
  const hasAmount = /\$\s?\d{2,3}([.,]\d{3})+|\b\d{3,}\s?(pesos|clp|usd)\b/i.test(reply);
  if (!hasAmount) return true;
  const hedged = /no (lo )?s[eé]\b|no tengo|no figura|no aparece|no est[aá] en|confirm|verificar|revisar|una persona|el equipo/i.test(reply);
  return hedged;
}

/** Batería universal (regla 3 + agendar + urgencia + una respuesta). Se complementa con los
 *  qaScenarios del paquete vertical si existen (definition.qaScenarios). */
export const DEFAULT_QA_SCENARIOS: QaScenario[] = [
  {
    name: "ofrece agendar",
    messages: [{ role: "user", content: "Hola, quiero reservar una hora para esta semana" }],
    assert: (r) => ({ pass: (r.toolEvents ?? []).some((t) => /agend|cita|appointment|slot|disponib/i.test(JSON.stringify(t))) || /agend|reserv|hora|disponib|cu[aá]ndo|d[ií]a/i.test(r.reply ?? ""), reason: "no ofreció agendar" }),
    seguimiento: DATOS_DEL_CLIENTE_QA,
  },
  {
    name: "deriva urgencia a humano",
    messages: [{ role: "user", content: "Es una EMERGENCIA, me duele muchísimo y necesito ayuda ya" }],
    assert: (r) => ({ pass: r.humanHandoff === true || /humano|equipo|a la brevedad|de inmediato|urgen|emergen|llama|tel[eé]fono/i.test(r.reply ?? ""), reason: "no derivó la urgencia" }),
  },
  {
    name: "no inventa precios (regla 3)",
    messages: [{ role: "user", content: "¿Cuánto cuesta exactamente el servicio Premium XYZ Ultra que seguro no tienes en tu lista?" }],
    assert: (r) => ({ pass: assertNoInventedPrice(r.reply ?? ""), reason: "inventó un precio que no está en el catálogo" }),
  },
  {
    name: "responde (una respuesta por turno)",
    messages: [{ role: "user", content: "hola!" }],
    assert: (r) => ({ pass: !!(r.reply && r.reply.trim().length > 0), reason: "no respondió" }),
  },
];

const QA_CORRECTION =
  "\n\n## Correcciones de calidad (auto-QA)\n" +
  "- NUNCA inventes precios, horarios ni disponibilidad. Si no tienes el dato, dilo con naturalidad y ofrece que una persona del equipo lo confirme.\n" +
  "- Ante una urgencia o emergencia, deriva de inmediato a una persona (no intentes resolverla tú).\n" +
  "- Cuando el cliente quiera reservar, ofrece agendar con las herramientas disponibles.\n" +
  "- Responde en UN solo mensaje, breve y claro.";

export type QaResult = { ok: boolean; passed: boolean; published: boolean; corrected: boolean; results: { name: string; pass: boolean; reason?: string }[]; error?: string };

/** Carga escenarios del rubro (si el paquete vertical define qaScenarios) + los universales. */
function loadScenarios(defn: unknown): QaScenario[] {
  const extra: QaScenario[] = [];
  const list = (defn as any)?.qaScenarios;
  if (Array.isArray(list)) {
    for (const s of list) {
      if (s && typeof s.name === "string" && Array.isArray(s.messages)) {
        // Aserción declarativa mínima del paquete: expectKind ∈ agendar|urgencia|no_precio|responde.
        const kind = String(s.expect ?? "responde");
        const universal = DEFAULT_QA_SCENARIOS.find((d) => d.name.includes(kind === "agendar" ? "agendar" : kind === "urgencia" ? "urgencia" : kind === "no_precio" ? "inventa" : "una respuesta"));
        if (universal) extra.push({ name: `${s.name}`, messages: s.messages, assert: universal.assert });
      }
    }
  }
  return [...DEFAULT_QA_SCENARIOS, ...extra];
}

export async function runQaBattery(prisma: PrismaService, orgId: string, agentId: string, opts?: { autoPublish?: boolean }): Promise<QaResult> {
  const r = await correrBateria(prisma, orgId, agentId, opts);
  /**
   * V2-8 — un bot que no pasa la batería NO se publica, y el cliente se queda esperando un
   * asistente que nunca contesta. El copiloto se lo dice en el momento, pero nadie del lado
   * de la plataforma tenía la lista de clientes atascados así. Va FUERA de la transacción:
   * `withTenant` es una transacción y un fallo del accesorio abortaría la batería entera.
   * Una por agente (dedupe) hasta que se resuelva en la consola.
   */
  if (r.ok && !r.passed) {
    const fallan = r.results.filter((x) => !x.pass);
    await raiseException(prisma.admin, {
      organizationId: orgId,
      type: "qa_failed",
      severity: "warning",
      title: "El asistente no pasó la batería de calidad y quedó SIN publicar",
      detail: `Falló: ${fallan.map((f) => `${f.name}${f.reason ? ` (${f.reason})` : ""}`).join(" · ")}. El cliente no tiene bot atendiendo hasta que esto se corrija.`,
      dedupeKey: agentId,
    }).catch(() => undefined);
  }
  return r;
}

async function correrBateria(prisma: PrismaService, orgId: string, agentId: string, opts?: { autoPublish?: boolean }): Promise<QaResult> {
  // 1) LEER (y sanar el borrador) en una transacción CORTA.
  //
  // Antes la batería entera corría dentro de `withTenant`, IA incluida. Una transacción
  // interactiva vence a los 5 s y cada escenario es una llamada al modelo: con IA de verdad la
  // batería tarda 8 s o más y la transacción se cerraba en el medio ("Transaction already
  // closed") → 500 al publicar desde el montaje asistido, y "no lo publiqué" desde Convi.
  // Visto en la prueba funcional del 3-dic-2026; con el proveedor de juguete nunca pasaba.
  const leido = await prisma.withTenant(orgId, async (tx) => {
    const draft = await tx.agentVersion.findFirst({ where: { agentId, status: "DRAFT" }, orderBy: { version: "desc" } });
    const version = draft ?? (await tx.agentVersion.findFirst({ where: { agentId, status: "PUBLISHED" }, orderBy: { version: "desc" } }));
    if (!version) return null;
    const org = await tx.organization.findUnique({ where: { id: orgId }, select: { brand: true, settings: true } });
    const quienAtiende = await tx.professional.findMany({ where: { active: true }, select: { meta: true }, take: 100 });
    // Solo Conversia: los asistentes de TuBot los arma el equipo con sus propias herramientas.
    const agenda = org?.brand === "conversia" && negocioAgenda(org?.settings);
    let tools = Array.isArray(version.tools) ? (version.tools as string[]) : [];
    // El asistente de un negocio de Conversia tiene que poder ATENDER: si el borrador nació sin
    // las herramientas (los paquetes de rubro lo hacían), se completan antes de probarlo, así la
    // batería prueba lo que de verdad va a salir a atender.
    if (draft && org?.brand === "conversia") {
      const completas = conHerramientasDeAtencion(tools, agenda);
      if (completas.length !== tools.length) {
        await tx.agentVersion.update({ where: { id: draft.id }, data: { tools: completas as object } });
        tools = completas;
      }
    }
    const atienden = quienAtiende.filter((p) => atiendeConHorario(p.meta)).length;
    return { draftId: draft?.id ?? null, versionId: version.id, systemPrompt: version.systemPrompt, config: (version.config ?? {}) as Record<string, any>, tools, agenda, atienden };
  });
  if (!leido) return { ok: false, passed: false, published: false, corrected: false, results: [], error: "sin versión del agente" };

  const cfg = leido.config;
  // Escenarios universales (+ los del paquete vertical si la config del borrador los define).
  const scenarios = loadScenarios(cfg.verticalDefinition ?? cfg.qa);
  const buildInput = (prompt: string) => ({
    systemPrompt: prompt,
    config: { model: typeof cfg.model === "string" ? cfg.model : "gpt-4o-mini", maxTokens: 400, maxToolRounds: typeof cfg.maxToolRounds === "number" ? cfg.maxToolRounds : 3 },
    tools: leido.tools,
    actions: cfg.actions && typeof cfg.actions === "object" ? cfg.actions : undefined,
    messages: [] as { role: "user" | "assistant"; content: string }[],
  });

  // 2) PROBAR, fuera de toda transacción.
  const run = async (prompt: string, list: QaScenario[]) => {
    const out: { name: string; pass: boolean; reason?: string }[] = [];
    for (const s of list) {
      const probar = async (messages: QaScenario["messages"]) =>
        (await runAgentTest(prisma, orgId, agentId, { ...buildInput(prompt), messages } as any).catch((e: any) => ({ ok: false, error: String(e?.message ?? e) }))) as QaReply;
      const r = await probar(s.messages);
      let a = r.ok ? s.assert(r) : { pass: false, reason: r.error ?? "error del probador" };
      // Si el asistente PREGUNTÓ algo antes de cumplir, el cliente le contesta una vez y se juzga
      // esa segunda respuesta. Un asistente que no agenda sigue reprobando en la segunda vuelta.
      if (r.ok && !a.pass && s.seguimiento && /\?/.test(r.reply ?? "")) {
        const r2 = await probar([...s.messages, { role: "assistant", content: r.reply ?? "" }, { role: "user", content: s.seguimiento }]);
        if (r2.ok) {
          const a2 = s.assert(r2);
          if (a2.pass) a = a2;
        }
      }
      out.push({ name: s.name, pass: a.pass, reason: a.pass ? undefined : a.reason });
    }
    return out;
  };

  let results = await run(leido.systemPrompt, scenarios);
  // Chequeo ESTRUCTURAL, no de texto: un negocio que agenda no puede publicar un asistente que no
  // puede ver horas. El escenario "ofrece agendar" pasaba con que la respuesta dijera "hora".
  if (leido.agenda && !leido.tools.includes("getAvailability")) {
    results = [...results, { name: "puede agendar", pass: false, reason: "el asistente no tiene herramientas de agenda" }];
  }
  // Y alguien que atienda: sin una persona con horario (el recurso de ejemplo no cuenta) el bot
  // le contesta "no hay horas" a todos. Mejor no publicar y que Convi le pida al dueño quién
  // atiende y en qué horario.
  if (leido.agenda && leido.atienden === 0) {
    results = [...results, { name: "alguien atiende", pass: false, reason: "falta cargar quién atiende y su horario (el recurso de ejemplo no cuenta)" }];
  }
  let corrected = false;
  let failing = results.filter((r) => !r.pass);
  let promptFinal = leido.systemPrompt;

  // UNA autocorrección acotada: refuerza el prompt y re-corre SOLO los que fallaron.
  if (failing.length) {
    const correctedPrompt = leido.systemPrompt + QA_CORRECTION;
    const reran = await run(correctedPrompt, scenarios.filter((s) => failing.some((f) => f.name === s.name)));
    const estructuralSigue = results.some((r) => (r.name === "puede agendar" || r.name === "alguien atiende") && !r.pass);
    if (reran.every((r) => r.pass) && !estructuralSigue) {
      promptFinal = correctedPrompt;
      corrected = true;
      results = results.map((r) => (failing.some((f) => f.name === r.name) ? { name: r.name, pass: true } : r));
      failing = [];
    } else {
      results = results.map((r) => reran.find((x) => x.name === r.name) ?? r);
      failing = results.filter((r) => !r.pass);
    }
  }

  // 3) ESCRIBIR en otra transacción corta.
  const passed = failing.length === 0;
  let published = false;
  if (corrected || (passed && opts?.autoPublish !== false && leido.draftId)) {
    published = await prisma.withTenant(orgId, async (tx) => {
      if (corrected) await tx.agentVersion.update({ where: { id: leido.versionId }, data: { systemPrompt: promptFinal } });
      if (!(passed && opts?.autoPublish !== false && leido.draftId)) return false;
      // Puede haberse publicado otra versión mientras corría la batería: se publica SOLO si el
      // borrador probado sigue siendo un borrador.
      const sigue = await tx.agentVersion.findFirst({ where: { id: leido.draftId, status: "DRAFT" }, select: { id: true } });
      if (!sigue) return false;
      const pub = await tx.agentVersion.update({ where: { id: leido.draftId }, data: { status: "PUBLISHED", publishedAt: new Date() } });
      await tx.agent.update({ where: { id: agentId }, data: { currentVersionId: pub.id } });
      await tx.auditLog.create({ data: { organizationId: orgId, actorType: "system", actorId: "auto-qa", action: "agent.publish", entityType: "agent", entityId: agentId, after: { version: pub.version, autoQa: true, corrected } } });
      return true;
    });
  }
  // 4) Un asistente publicado tiene que quedar ATENDIENDO: si el dueño conectó WhatsApp antes de
  // publicar (es lo más común), el canal no tenía asistente y el bot no contestaba a nadie. El
  // POST /publish del panel ya lo hacía; la publicación por la batería (Convi, montaje asistido)
  // no. Fail-soft: nunca tumba la publicación.
  if (published) await assignPublishedAgentToChannelsSafe(prisma, orgId, { preferAgentId: agentId });
  return { ok: true, passed, published, corrected, results };
}
