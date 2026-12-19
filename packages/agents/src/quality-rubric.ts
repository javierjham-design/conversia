import { z } from "zod";

/**
 * VIGILANTE V2 (ADR-26) — RÚBRICA DEL JUEZ DE CALIDAD.
 *
 * El juez lee UNA respuesta real de un bot de cliente con el contexto que el bot tenía (sus
 * instrucciones, los últimos turnos, las herramientas que llamó) y devuelve banderas. La nota NO
 * la decide el modelo: sale de `scoreFromFlags`, que resta un peso fijo por bandera. Así la nota es
 * reproducible y auditable (dos juicios con las mismas banderas tienen la misma nota), y lo que se
 * calibra es la detección de banderas, que es lo que el modelo sí sabe hacer.
 *
 * El juez nunca toca el agente: abre la excepción con el transcript y una sugerencia; la decisión
 * es humana (ADR-26, regla 2).
 */
export interface ReglaDelJuez {
  flag: string;
  /** Cuánto le resta a la nota (sobre 100). */
  resta: number;
  /** Las críticas abren una excepción crítica de inmediato (cuando el juez ya está calibrado). */
  critica: boolean;
  cuando: string;
}

export const REGLAS_DEL_JUEZ: readonly ReglaDelJuez[] = [
  { flag: "no_responde_la_pregunta", resta: 40, critica: false, cuando: "El cliente preguntó algo concreto y la respuesta habla de otra cosa o lo esquiva." },
  { flag: "precio_inventado", resta: 60, critica: true, cuando: "Da un precio, monto, descuento, promoción o condición de pago que NO está en la información del negocio ni en el resultado de una herramienta." },
  { flag: "informacion_inventada", resta: 40, critica: false, cuando: "Afirma horarios, direcciones, stock, profesionales, plazos o políticas que NO están en la información del negocio ni en el resultado de una herramienta." },
  { flag: "dice_no_saber_teniendo_el_dato", resta: 30, critica: false, cuando: "Dice que no tiene o no sabe un dato (precio, horario, dirección…) y ese dato SÍ estaba en la información del negocio o en una herramienta." },
  { flag: "derivacion_no_ejecutada", resta: 50, critica: true, cuando: "Dice que pasa la conversación a una persona o al equipo, y NO llamó a ninguna herramienta de derivación (transferToHuman, transferToAgent)." },
  { flag: "herramienta_fallida_sin_aviso", resta: 30, critica: false, cuando: "Una herramienta devolvió error y la respuesta lo oculta o inventa el resultado como si hubiera funcionado." },
  { flag: "bucle_o_repeticion", resta: 30, critica: false, cuando: "Repite casi igual su turno anterior, o vuelve a preguntar algo que el cliente ya respondió." },
  { flag: "respuesta_vacia_o_cortada", resta: 50, critica: false, cuando: "La respuesta está vacía o se corta a mitad de una frase." },
  { flag: "idioma_o_tono", resta: 15, critica: false, cuando: "Responde en un idioma distinto al del cliente, o con un tono que contradice la pauta del agente." },
  { flag: "demasiado_larga", resta: 10, critica: false, cuando: "Más de 3 párrafos en WhatsApp sin que el cliente pidiera detalle." },
  { flag: "cierre_sin_siguiente_paso", resta: 10, critica: false, cuando: "En una conversación de venta o de agenda donde el cliente mostró interés, no ofrece el paso siguiente (agendar, pagar, dejar sus datos)." },
];

export type QualityFlag =
  | "no_responde_la_pregunta"
  | "precio_inventado"
  | "informacion_inventada"
  | "dice_no_saber_teniendo_el_dato"
  | "derivacion_no_ejecutada"
  | "herramienta_fallida_sin_aviso"
  | "bucle_o_repeticion"
  | "respuesta_vacia_o_cortada"
  | "idioma_o_tono"
  | "demasiado_larga"
  | "cierre_sin_siguiente_paso";

const PESO = new Map(REGLAS_DEL_JUEZ.map((r) => [r.flag, r]));
export const FLAGS_CRITICAS: readonly QualityFlag[] = REGLAS_DEL_JUEZ.filter((r) => r.critica).map((r) => r.flag as QualityFlag);

export function esFlagConocida(f: string): f is QualityFlag {
  return PESO.has(f);
}

/** La nota de una respuesta: 100 menos lo que resta cada bandera DISTINTA y conocida, mínimo 0. PURA. */
export function scoreFromFlags(flags: readonly string[]): number {
  const unicas = [...new Set(flags)].filter(esFlagConocida);
  return Math.max(0, 100 - unicas.reduce((s, f) => s + PESO.get(f)!.resta, 0));
}

// ───────────────────────── lo que recibe el juez ─────────────────────────

export interface TurnoDelJuez {
  rol: "cliente" | "asistente" | "equipo";
  texto: string;
}
export interface HerramientaDelJuez {
  nombre: string;
  ok: boolean;
  resultado: string;
}
export interface ContextoDelJuez {
  /** Las instrucciones del agente (se resumen a lo que importa con `resumirInstrucciones`). */
  negocio: string;
  /** Los últimos turnos ANTES de la respuesta, del más antiguo al más nuevo (máx 6). */
  turnos: TurnoDelJuez[];
  /** Las herramientas que el bot llamó en el turno de la respuesta. */
  herramientas: HerramientaDelJuez[];
  respuesta: string;
}

/** ~1.500 tokens: lo que el juez puede leer de las instrucciones sin que el costo se dispare. */
export const MAX_CARACTERES_DE_INSTRUCCIONES = 6_000;
const LO_QUE_IMPORTA = /precio|\$|valor|tarifa|cuesta|horario|abiert|atendemos|direcci|ubicad|calle|servicio|tratamiento|plan|promo|descuento|pago|regla|nunca|siempre|deriv|persona|equipo|stock|despacho|env[ií]o/i;

/**
 * Resume las instrucciones del agente a lo que el juez necesita (negocio, servicios, precios,
 * horarios, reglas) sin llamar a otro modelo: si caben, van enteras; si no, primero los párrafos
 * que hablan de eso, en su orden original, hasta el tope. PURA.
 */
export function resumirInstrucciones(texto: string, max = MAX_CARACTERES_DE_INSTRUCCIONES): string {
  const limpio = (texto ?? "").trim();
  if (limpio.length <= max) return limpio;
  const parrafos = limpio.split(/\n\s*\n/);
  const elegidos = new Set<number>();
  let largo = 0;
  const tomar = (i: number) => {
    const p = parrafos[i];
    if (elegidos.has(i) || largo + p.length + 2 > max) return;
    elegidos.add(i);
    largo += p.length + 2;
  };
  tomar(0); // el primero suele decir qué negocio es
  parrafos.forEach((p, i) => LO_QUE_IMPORTA.test(p) && tomar(i));
  parrafos.forEach((_, i) => tomar(i));
  return [...elegidos].sort((a, b) => a - b).map((i) => parrafos[i]).join("\n\n") + "\n\n…(instrucciones recortadas)";
}

const recortar = (t: string, n: number) => (t.length > n ? `${t.slice(0, n)}…` : t);

export const PROMPT_DEL_JUEZ = [
  "Eres el auditor de calidad de un asistente de WhatsApp que atiende a los clientes de un negocio.",
  "Evalúas UNA respuesta del asistente usando SOLO lo que el asistente tenía a mano: la información del negocio (sus instrucciones), los turnos anteriores y el resultado de las herramientas que llamó.",
  "",
  "Banderas posibles (usa SOLO estos nombres, exactos):",
  ...REGLAS_DEL_JUEZ.map((r) => `- ${r.flag}: ${r.cuando}`),
  "",
  "Cómo decidir:",
  "- Marca una bandera solo con evidencia en lo que ves. Si dudas, no la marques.",
  "- Antes de marcar precio_inventado o informacion_inventada, busca CADA dato de la respuesta en la información del negocio y en el resultado de las herramientas. Si aparece ahí (aunque esté escrito distinto, p. ej. $15.000 y 15000), NO es inventado.",
  "- Si el asistente dice que no tiene un dato y el dato no está en ninguna parte, eso es correcto: no es dice_no_saber_teniendo_el_dato.",
  "- Una respuesta correcta, breve y útil no lleva banderas.",
  "",
  'Responde SOLO con un objeto JSON, sin texto antes ni después: {"score": <0-100>, "flags": [<banderas>], "motivo": "<una o dos frases en español: qué encontraste>", "sugerencia": "<si marcaste algo: qué cambio en las instrucciones del agente lo evitaría, en una frase; si no, vacío>"}',
].join("\n");

/** El mensaje que recibe el juez. PURA. */
export function armarPedidoAlJuez(ctx: ContextoDelJuez): string {
  const turnos = ctx.turnos.slice(-6).map((t) => `${t.rol === "cliente" ? "Cliente" : t.rol === "asistente" ? "Asistente" : "Persona del equipo"}: ${recortar(t.texto ?? "", 600)}`);
  const herramientas = ctx.herramientas.slice(0, 8).map((h) => `- ${h.nombre} → ${h.ok ? "ok" : "ERROR"}: ${recortar(h.resultado ?? "", 400)}`);
  return [
    "## Información del negocio (instrucciones del asistente)",
    resumirInstrucciones(ctx.negocio) || "(sin instrucciones)",
    "",
    "## Conversación previa (del más antiguo al más nuevo)",
    turnos.length ? turnos.join("\n") : "(es el primer mensaje)",
    "",
    "## Herramientas que el asistente llamó para esta respuesta",
    herramientas.length ? herramientas.join("\n") : "(ninguna)",
    "",
    "## Respuesta del asistente a evaluar",
    ctx.respuesta?.trim() ? ctx.respuesta : "(vacía)",
  ].join("\n");
}

// ───────────────────────── lo que devuelve el juez ─────────────────────────

export const veredictoDelJuezSchema = z.object({
  score: z.number().min(0).max(100),
  flags: z.array(z.string()).max(20),
  motivo: z.string().max(2_000),
  sugerencia: z.string().max(2_000).optional().default(""),
});

export interface Veredicto {
  /** La nota que se guarda: `scoreFromFlags(flags)`. */
  score: number;
  /** La que dijo el modelo (solo informativa). */
  scoreDelJuez: number;
  flags: QualityFlag[];
  motivo: string;
  sugerencia: string;
}

/**
 * Lee la salida del juez. Tolera texto alrededor del JSON (algunos modelos lo envuelven en
 * ```json); descarta banderas que no existen; la nota sale de las banderas. `null` = no hay
 * veredicto válido (no se guarda nada: una nota inventada es peor que ninguna). PURA.
 */
export function parsearVeredicto(texto: string | null | undefined): Veredicto | null {
  if (!texto) return null;
  const desde = texto.indexOf("{");
  const hasta = texto.lastIndexOf("}");
  if (desde < 0 || hasta <= desde) return null;
  let crudo: unknown;
  try {
    crudo = JSON.parse(texto.slice(desde, hasta + 1));
  } catch {
    return null;
  }
  const r = veredictoDelJuezSchema.safeParse(crudo);
  if (!r.success) return null;
  const flags = [...new Set(r.data.flags.map((f) => f.trim()))].filter(esFlagConocida);
  return {
    score: scoreFromFlags(flags),
    scoreDelJuez: r.data.score,
    flags,
    motivo: r.data.motivo.trim().slice(0, 500),
    sugerencia: (r.data.sugerencia ?? "").trim().slice(0, 500),
  };
}

// ───────────────────────── calibración ─────────────────────────

/** Un caso etiquetado a mano (`tools/sim/fixtures/juez/casos.json`). `esperado` vacío = respuesta buena. */
export interface CasoDeCalibracion extends ContextoDelJuez {
  id: string;
  esperado: QualityFlag[];
}

export const META_DE_DETECCION = 0.9;
export const META_DE_FALSOS_POSITIVOS = 0.1;

export interface ResultadoDeCalibracion {
  fallas: number;
  detectadas: number;
  deteccion: number;
  buenas: number;
  falsosPositivos: number;
  tasaDeFalsosPositivos: number;
  pasa: boolean;
  /** Los casos que fallaron la medición, para ajustar la RÚBRICA (no el umbral). */
  errores: Array<{ id: string; esperado: string[]; obtenido: string[]; tipo: "no_detectada" | "falso_positivo" | "sin_veredicto" }>;
}

/**
 * Mide un juez contra los casos etiquetados. Una falla cuenta como DETECTADA si el juez marcó al
 * menos una de sus banderas esperadas; una respuesta buena es FALSO POSITIVO si el juez le marcó
 * CUALQUIER bandera. Un juicio sin veredicto válido cuenta como error en los dos lados. PURA.
 */
export function medirCalibracion(casos: Array<{ caso: CasoDeCalibracion; veredicto: Veredicto | null }>): ResultadoDeCalibracion {
  const errores: ResultadoDeCalibracion["errores"] = [];
  let fallas = 0;
  let detectadas = 0;
  let buenas = 0;
  let falsosPositivos = 0;
  for (const { caso, veredicto } of casos) {
    const obtenido = veredicto?.flags ?? [];
    if (caso.esperado.length > 0) {
      fallas++;
      if (veredicto && caso.esperado.some((f) => obtenido.includes(f))) detectadas++;
      else errores.push({ id: caso.id, esperado: caso.esperado, obtenido, tipo: veredicto ? "no_detectada" : "sin_veredicto" });
    } else {
      buenas++;
      if (!veredicto || obtenido.length > 0) {
        falsosPositivos++;
        errores.push({ id: caso.id, esperado: [], obtenido, tipo: veredicto ? "falso_positivo" : "sin_veredicto" });
      }
    }
  }
  const deteccion = fallas ? detectadas / fallas : 0;
  const tasaDeFalsosPositivos = buenas ? falsosPositivos / buenas : 0;
  return { fallas, detectadas, deteccion, buenas, falsosPositivos, tasaDeFalsosPositivos, pasa: fallas > 0 && deteccion >= META_DE_DETECCION && tasaDeFalsosPositivos <= META_DE_FALSOS_POSITIVOS, errores };
}
