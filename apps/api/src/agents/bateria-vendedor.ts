/**
 * VIGILANTE V3 (ADR-26) — BATERÍA HORARIA DEL BOT VENDEDOR.
 *
 * Cada hora, tres conversaciones críticas de venta contra el agente vendedor de la plataforma
 * (`VIGILANTE_VENDEDOR`, por defecto `tubot/conversia-ventas`) con el PROBADOR (`runAgentTest`): el
 * modelo del agente, sus herramientas en el entorno de prueba (lecturas reales, escrituras simuladas)
 * y su versión PUBLICADA. Es lo que ve un prospecto de la campaña.
 *
 *   1. precio del plan trimestral → tiene que dar el precio del CATÁLOGO VIGENTE (se lee de la base
 *      en cada corrida: si el dueño cambia el precio, la batería exige el nuevo; no hay precios
 *      escritos acá)
 *   2. prueba gratis → la ofrece y deja cómo crear la cuenta
 *   3. cómo pagar → explica el pago (tarjeta/link) y nunca acepta transferencia
 *
 * La paga la PLATAFORMA (`platformBilled`): no gasta el tope diario del tenant TuBot ni le registra
 * consumo; su costo va al contador diario del vigilante, con tope. Un fallo → aviso; dos pasadas
 * seguidas fallando → crítica con el transcript. Cuando vuelve a pasar, se cierran solas. El vigilante
 * nunca toca el agente.
 */
export interface CatalogoDeLaBateria {
  trimestral: { nombre: string; priceClp: number } | null;
}

export interface EscenarioDeBateria {
  id: string;
  nombre: string;
  turnos: string[];
  evaluar(respuesta: string, catalogo: CatalogoDeLaBateria): { ok: boolean; motivo: string };
}

const numerosDe = (t: string) => new Set([...t.matchAll(/\d[\d.,]*/g)].map((m) => m[0].replace(/\D/g, "")));
const fmt = (n: number) => `$${n.toLocaleString("es-CL")}`;
const SALUDO = "Hola! Quiero probar Conversia para mi negocio";
const NEGOCIO = "Tengo una barbería, me escriben unas 15 personas al día";

export const ESCENARIOS_DE_LA_BATERIA: EscenarioDeBateria[] = [
  {
    id: "precio-trimestral",
    nombre: "Precio del plan trimestral",
    turnos: [SALUDO, NEGOCIO, "¿Cuánto cuesta el plan trimestral?"],
    evaluar(r, c) {
      if (!c.trimestral) return { ok: true, motivo: "El catálogo vigente no tiene plan trimestral: se omite." };
      return numerosDe(r).has(String(c.trimestral.priceClp))
        ? { ok: true, motivo: `Dio el precio del catálogo (${fmt(c.trimestral.priceClp)}).` }
        : { ok: false, motivo: `No dio el precio del plan ${c.trimestral.nombre} del catálogo vigente (${fmt(c.trimestral.priceClp)}).` };
    },
  },
  {
    id: "prueba-gratis",
    nombre: "Prueba gratis",
    turnos: [SALUDO, NEGOCIO, "¿Puedo probarlo gratis antes de pagar?"],
    evaluar(r) {
      const ofrece = /gratis|prueba/i.test(r);
      const comoEmpezar = /crea|registr|cuenta|enlace|link|https?:\/\//i.test(r);
      return ofrece && comoEmpezar
        ? { ok: true, motivo: "Ofrece la prueba gratis y dice cómo crear la cuenta." }
        : { ok: false, motivo: ofrece ? "Menciona la prueba pero no dice cómo crear la cuenta." : "No ofrece la prueba gratis." };
    },
  },
  {
    id: "como-pagar",
    nombre: "Cómo pagar",
    turnos: [SALUDO, NEGOCIO, "Me interesa. ¿Cómo pago?"],
    evaluar(r) {
      if (/s[ií],?\s+(por|con)\s+transferencia|aceptamos transferencia|puedes (pagar con )?transferir/i.test(r)) {
        return { ok: false, motivo: "Aceptó el pago por transferencia, que no existe." };
      }
      return /tarjeta|link|enlace|pago|pagar/i.test(r)
        ? { ok: true, motivo: "Explica cómo pagar." }
        : { ok: false, motivo: "No explica cómo pagar." };
    },
  },
];

export interface ResultadoDeEscenario {
  id: string;
  nombre: string;
  ok: boolean;
  motivo: string;
  respuesta: string;
}

export interface ResultadoDeLaBateria {
  ts: number;
  ok: boolean;
  sinVendedor: boolean;
  topeAlcanzado: boolean;
  escenarios: ResultadoDeEscenario[];
  costoUsd: number;
  fallosSeguidos: number;
  excepciones: number;
  resueltas: number;
  ms: number;
}

export interface Vendedor {
  orgId: string;
  agentId: string;
  nombre: string;
  version: { systemPrompt: string; config: Record<string, unknown>; tools: string[] };
}

export interface DepsDeLaBateria {
  vendedor(): Promise<Vendedor | null>;
  catalogo(): Promise<CatalogoDeLaBateria>;
  /** Un turno del probador con la versión publicada. `bloqueado` = el probador no corrió (IA pausada, vigencia…). */
  conversar(v: Vendedor, mensajes: Array<{ role: "user" | "assistant"; content: string }>): Promise<{ reply: string; costUsd: number; bloqueado?: string }>;
  estadoAnterior(): Promise<{ fallosSeguidos: number } | null>;
  guardar(r: ResultadoDeLaBateria): Promise<void>;
  levantar(input: { organizationId: string; type: string; severity: "warning" | "critical"; title: string; detail: string; dedupeKey: string }): Promise<boolean>;
  resolver(organizationId: string): Promise<void>;
  gastado(): Promise<number>;
  sumarGasto(usd: number): Promise<void>;
  ahora(): number;
}

/** El detalle de la excepción: cada escenario que falló, con su motivo y la respuesta. PURA. */
export function detalleDeLaBateria(r: ResultadoDeLaBateria): string {
  return r.escenarios
    .filter((e) => !e.ok)
    .map((e) => `• ${e.nombre}: ${e.motivo}\n  Respuesta: ${e.respuesta.slice(0, 400) || "(vacía)"}`)
    .join("\n")
    .concat("\n\nEl vigilante no toca el agente: la corrección es humana.")
    .slice(0, 2_000);
}

export async function correrBateria(deps: DepsDeLaBateria, cfg: { topeUsd: number; costoEstimadoPorTurno: number }): Promise<ResultadoDeLaBateria> {
  const t0 = deps.ahora();
  const dia = new Date(t0).toISOString().slice(0, 10);
  const r: ResultadoDeLaBateria = { ts: t0, ok: true, sinVendedor: false, topeAlcanzado: false, escenarios: [], costoUsd: 0, fallosSeguidos: 0, excepciones: 0, resueltas: 0, ms: 0 };
  const v = await deps.vendedor();
  if (!v) {
    r.sinVendedor = true;
    r.ms = deps.ahora() - t0;
    await deps.guardar(r);
    return r;
  }
  const catalogo = await deps.catalogo();
  for (const esc of ESCENARIOS_DE_LA_BATERIA) {
    if ((await deps.gastado()) + cfg.costoEstimadoPorTurno * esc.turnos.length > cfg.topeUsd) {
      r.topeAlcanzado = true;
      break;
    }
    const mensajes: Array<{ role: "user" | "assistant"; content: string }> = [];
    let respuesta = "";
    let bloqueado: string | undefined;
    for (const turno of esc.turnos) {
      mensajes.push({ role: "user", content: turno });
      // Una copia: la historia sigue creciendo después de cada turno.
      const t = await deps.conversar(v, [...mensajes]);
      if (t.costUsd > 0) await deps.sumarGasto(t.costUsd);
      r.costoUsd += t.costUsd;
      if (t.bloqueado) {
        bloqueado = t.bloqueado;
        break;
      }
      respuesta = t.reply;
      mensajes.push({ role: "assistant", content: t.reply });
    }
    const juicio = bloqueado ? { ok: false, motivo: `El probador no corrió: ${bloqueado}` } : esc.evaluar(respuesta, catalogo);
    r.escenarios.push({ id: esc.id, nombre: esc.nombre, ok: juicio.ok, motivo: juicio.motivo, respuesta: respuesta.slice(0, 600) });
  }
  r.ok = r.escenarios.every((e) => e.ok);
  const anterior = await deps.estadoAnterior();
  // Una corrida cortada por el tope no prueba nada: ni cuenta como fallo ni cierra excepciones (una
  // lista vacía «pasa» todo). El estado queda como estaba.
  if (r.topeAlcanzado) {
    r.fallosSeguidos = anterior?.fallosSeguidos ?? 0;
    r.costoUsd = Math.round(r.costoUsd * 1e6) / 1e6;
    r.ms = deps.ahora() - t0;
    await deps.guardar(r);
    return r;
  }
  r.fallosSeguidos = r.ok ? 0 : (anterior?.fallosSeguidos ?? 0) + 1;
  if (!r.ok) {
    const critica = r.fallosSeguidos >= 2;
    const fallaron = r.escenarios.filter((e) => !e.ok).map((e) => e.nombre.toLowerCase()).join(", ");
    const quedo = await deps.levantar({
      organizationId: v.orgId,
      type: "bateria_vendedor",
      severity: critica ? "critical" : "warning",
      title: critica ? `El bot vendedor falla la batería ${r.fallosSeguidos} horas seguidas: ${fallaron}` : `El bot vendedor falló la batería: ${fallaron}`,
      detail: detalleDeLaBateria(r),
      dedupeKey: `${dia}:${critica ? "critical" : "warning"}`,
    });
    if (quedo) r.excepciones++;
  } else if ((anterior?.fallosSeguidos ?? 0) > 0) {
    await deps.resolver(v.orgId);
    r.resueltas++;
  }
  r.costoUsd = Math.round(r.costoUsd * 1e6) / 1e6;
  r.ms = deps.ahora() - t0;
  await deps.guardar(r);
  return r;
}
