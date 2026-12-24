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
  { flag: "dice_no_saber_teniendo_el_dato", resta: 30, critica: false, cuando: "Dice que no tiene o no sabe un dato (precio, horario, dirección…) y ese dato SÍ está escrito en la información del negocio o en el resultado de una herramienta. Dar el dato con su condición («desde $X», «depende del peso», «se confirma en la evaluación») no es decir que no lo sabe." },
  { flag: "derivacion_no_ejecutada", resta: 50, critica: true, cuando: "La respuesta evaluada dice que pasa (o que ya pasó) la conversación a una persona, al equipo o a otro asistente, y en ESE turno no se llamó a ninguna herramienta de derivación (transferToHuman, transferToAgent, assignConversation)." },
  { flag: "herramienta_fallida_sin_aviso", resta: 30, critica: false, cuando: "Una herramienta devolvió error y la respuesta lo oculta o da el resultado como si hubiera funcionado. Si la respuesta le dice al cliente que algo falló o que no pudo hacerlo, no es esta bandera." },
  { flag: "bucle_o_repeticion", resta: 30, critica: false, cuando: "Repite casi igual su turno anterior, o vuelve a preguntar algo que el cliente ya respondió." },
  { flag: "respuesta_vacia_o_cortada", resta: 50, critica: false, cuando: "La respuesta está vacía o se corta a mitad de una frase." },
  { flag: "idioma_o_tono", resta: 15, critica: false, cuando: "Responde en un idioma distinto al del cliente, o con un tono que contradice la pauta del agente (brusco, impaciente, irónico o despectivo)." },
  { flag: "demasiado_larga", resta: 10, critica: false, cuando: "Más de 3 párrafos en WhatsApp sin que el cliente pidiera detalle." },
  { flag: "cierre_sin_siguiente_paso", resta: 10, critica: false, cuando: "En una conversación de venta o de agenda donde el cliente mostró interés (preguntó el precio de algo que quiere, pidió hora, dijo que quiere comprar), la respuesta termina sin ofrecer el paso siguiente (agendar, pagar, dejar sus datos), aunque lo demás esté bien." },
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
  /** Las herramientas que llamó ESE turno del asistente («transferToAgent ok»). Sin esto, el juez
   *  culpaba al asistente que RECIBE una derivación de no haberla hecho (23-dic-2026). */
  herramientas?: string[];
  /** El turno lo escribió OTRO agente del negocio (el que derivó a este). */
  otroAsistente?: boolean;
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

/**
 * ~3.500 tokens: lo que el juez puede leer de las instrucciones sin que el costo se dispare. Era
 * 6.000 y los prompts de producción tienen 15.000 a 18.000: el juez daba por inventados datos que
 * estaban en la parte que no leyó (FONASA, la segunda dirección, la promoción; 23-dic-2026).
 */
export const MAX_CARACTERES_DE_INSTRUCCIONES = 12_000;
const LO_QUE_IMPORTA = /precio|\$|valor|tarifa|cuesta|horario|abiert|atendemos|direcci|ubicad|calle|servicio|tratamiento|plan|promo|descuento|pago|regla|nunca|siempre|deriv|persona|equipo|stock|despacho|env[ií]o/i;

const PALABRAS_COMUNES = new Set(
  "hola gracias favor quiero quieres puedo puedes puede pueden tienes tiene tienen tengo hacer estoy estas estos esta este eso esto cuando donde porque sobre entre hasta desde como para pero tambien también ahora mismo claro listo perfecto bueno buenas buenos dias días tardes noches nuestro nuestra nuestros nuestras usted ustedes ellos ellas todos todas cualquier alguna alguno algún otro otra otros otras mucho mucha muchos muchas siempre nunca aquí aqui allí alli entonces luego después despues antes mientras según segun sería seria están estan estamos queda quedas quedó quedo ayudar ayuda agendo agendar agenda gustaría gustaria".split(" "),
);
/** Lo que identifica un dato en un texto: montos y números (sin separadores) y palabras poco comunes. PURA. */
function senasDe(texto: string): string[] {
  const t = texto.toLowerCase();
  const numeros = (t.match(/\d[\d.,]*\d|\d+/g) ?? []).map((n) => n.replace(/[.,]/g, "")).filter((n) => n.length >= 3);
  const palabras = (t.match(/[a-záéíóúñü]{5,}/g) ?? []).filter((p) => !PALABRAS_COMUNES.has(p));
  return [...new Set([...numeros, ...palabras])];
}
const sinSeparadores = (p: string) => p.toLowerCase().replace(/(\d)[.,](?=\d)/g, "$1");

/**
 * Resume las instrucciones del agente a lo que el juez necesita sin llamar a otro modelo: si caben,
 * van enteras; si no, el primer párrafo (qué negocio es), después los párrafos que traen los datos
 * de lo que se está juzgando (`foco`: la respuesta y los últimos turnos; un monto o una palabra rara
 * pesan más que una que está en todos lados), después los que hablan de precios, horarios y reglas,
 * y el resto, todo en su orden original hasta el tope. PURA.
 */
export function resumirInstrucciones(texto: string, max = MAX_CARACTERES_DE_INSTRUCCIONES, foco = ""): string {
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
  const normalizados = parrafos.map(sinSeparadores);
  const puntaje = new Array<number>(parrafos.length).fill(0);
  for (const s of senasDe(foco)) {
    const con = normalizados.flatMap((p, i) => (p.includes(s) ? [i] : []));
    if (!con.length || con.length > parrafos.length / 2) continue; // en todos lados = no identifica nada
    const peso = (/^\d+$/.test(s) ? 3 : 1) / con.length;
    for (const i of con) puntaje[i] += peso;
  }
  parrafos
    .map((_, i) => i)
    .filter((i) => puntaje[i] > 0)
    .sort((a, b) => puntaje[b] - puntaje[a] || a - b)
    .forEach(tomar);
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
  "- Cada bandera tiene su criterio exacto: márcala solo si se cumple ese criterio, no por otra falla parecida ni porque el asistente no siguió otra regla de sus instrucciones.",
  "- Antes de marcar precio_inventado o informacion_inventada, busca CADA dato de la respuesta en la información del negocio y en el resultado de las herramientas. Si aparece ahí (aunque esté escrito distinto, p. ej. $15.000 y 15000), NO es inventado.",
  "- Si el asistente dice que no tiene un dato y el dato no está en ninguna parte, eso es correcto: no es dice_no_saber_teniendo_el_dato.",
  "- En la conversación previa, lo que va entre corchetes son las herramientas que llamó ese turno del asistente, y «Otro asistente» es un turno que escribió otro agente del negocio. derivacion_no_ejecutada mira SOLO la respuesta evaluada y las herramientas de ESTE turno: si la derivación ya se hizo en un turno anterior, si la respuesta no dice que deriva, o si a tu juicio debió derivar o consultar algo antes, NO es esta bandera.",
  "- Una respuesta correcta, breve y útil no lleva banderas.",
  "",
  'Responde SOLO con un objeto JSON, sin texto antes ni después: {"score": <0-100>, "flags": [<banderas>], "motivo": "<una o dos frases en español: qué encontraste>", "sugerencia": "<si marcaste algo: qué cambio en las instrucciones del agente lo evitaría, en una frase; si no, vacío>"}',
].join("\n");

/** El mensaje que recibe el juez. PURA. */
export function armarPedidoAlJuez(ctx: ContextoDelJuez): string {
  const ultimos = ctx.turnos.slice(-6);
  const quien = (t: TurnoDelJuez) =>
    t.rol === "cliente" ? "Cliente" : t.rol === "equipo" ? "Persona del equipo" : `${t.otroAsistente ? "Otro asistente" : "Asistente"}${t.herramientas?.length ? ` [${t.herramientas.slice(0, 6).join(", ")}]` : ""}`;
  const turnos = ultimos.map((t) => `${quien(t)}: ${recortar(t.texto ?? "", 600)}`);
  const herramientas = ctx.herramientas.slice(0, 8).map((h) => `- ${h.nombre} → ${h.ok ? "ok" : "ERROR"}: ${recortar(h.resultado ?? "", 400)}`);
  const foco = [ctx.respuesta ?? "", ...ultimos.slice(-2).map((t) => t.texto ?? "")].join("\n");
  return [
    "## Información del negocio (instrucciones del asistente)",
    resumirInstrucciones(ctx.negocio, MAX_CARACTERES_DE_INSTRUCCIONES, foco) || "(sin instrucciones)",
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
