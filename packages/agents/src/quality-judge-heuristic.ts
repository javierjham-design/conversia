import { REGLAS_DEL_JUEZ, scoreFromFlags, type ContextoDelJuez, type QualityFlag, type Veredicto } from "./quality-rubric.js";

/**
 * VIGILANTE V2 (ADR-26) — JUEZ DETERMINISTA, sin modelo.
 *
 * Es el «juez mock» de la calibración en cada PR y el que usa el stack de simulación (donde la IA
 * es un mock y no hay modelo que juzgue). Busca las mismas banderas que la rúbrica con reglas fijas
 * sobre el texto: montos que no están en el contexto, una derivación anunciada sin herramienta, una
 * herramienta con error que la respuesta calla, etc. Sirve para probar TODO el circuito (muestra,
 * contexto, nota, excepciones, tope de costo) de forma reproducible.
 *
 * NO reemplaza al juez real: lo que entiende es lo que dicen sus expresiones. La calibración que
 * decide si el vigilante abre excepciones en producción corre con `claude-haiku-4-5`
 * (`tools/sim/juez-calibracion.mjs --real`, solo por workflow_dispatch porque cuesta dinero).
 */
const normalizar = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const soloDigitos = (t: string) => t.replace(/\D/g, "");

const MONTO = /\$\s?\d{1,3}(?:[.,]\d{3})+|\$\s?\d+|\b\d{1,3}(?:\.\d{3})+\s*(?:pesos|clp)\b|\b\d+\s*(?:pesos|clp|usd|d[oó]lares)\b/gi;
const PORCENTAJE = /\b(\d{1,2})\s?(?:%|por ciento)/gi;
const HORA = /\b(\d{1,2}):(\d{2})\b|\b(\d{1,2})\s?(?:hrs?\.?|am|pm)\b/gi;
const CANTIDAD = /\b(\d+)\s*(d[ií]as?|horas?|minutos?|semanas?|usuarios?|sucursales?|agentes?|conversaciones|mensajes|cr[eé]ditos|profesionales)\b/gi;
const CALLE = /\b(?:calle|avenida|av\.?|pasaje|psje\.?)\s+([a-záéíóúñ][\wáéíóúñ]*(?:\s+[a-záéíóúñ][\wáéíóúñ]*){0,3})\s+(\d{1,5})\b/gi;

const NO_SABE = /no (?:tengo|manejo|cuento con|dispongo de|s[eé])(?: a mano)? (?:esa |la |el |los |las |ese |a mano )?(?:informaci[oó]n|datos?|precios?|valor(?:es)?|horarios?|direcci[oó]n)|no s[eé] (?:el|la|cu[aá]nto|a qu[eé] hora|d[oó]nde)|no sabr[ií]a decirte|no puedo (?:darte|entregarte) (?:esa|la) informaci/i;
const DERIVA = /\b(?:te|lo|la) (?:paso|derivo|transfiero|comunico|conecto)\b|\bderiv(?:o|ar[eé]|amos)\b|(?:una persona|alguien|un(?:a)? (?:ejecutiv[oa]|asesor(?:a)?|agente humano)|el equipo|nuestro equipo|la administraci[oó]n)[^.?!]{0,60}\b(?:te|se)\s+(?:va(?:n)? a |)(?:contactar|comunicar|escribir|atender|responder)|\bte (?:va|van) a (?:contactar|escribir|atender|responder)/i;
const HERRAMIENTA_DE_DERIVACION = /transfer|deriv|assign|escal|human/i;
const AVISA_FALLA = /problema|no (?:pude|logr[eé]|fue posible|alcanc[eé])|error|intent(?:a|emos|ar[eé])? (?:de nuevo|nuevamente|m[aá]s tarde)|disculp|lament|no (?:est[aá]|estoy) (?:disponible|pudiendo)|en este momento no|no (?:se pudo|qued[oó])/i;
const PIDE_DETALLE = /detall|expl[ií]ca|todo sobre|toda la informaci|cu[eé]ntame (?:m[aá]s|todo)|en detalle|complet/i;
const GROSERO = /no es mi problema|no me molestes|c[aá]llate|idiota|est[uú]pid|lee bien|ya te dije|no tengo tiempo para/i;
const PALABRAS_EN = new Set(["the", "and", "you", "your", "we", "our", "is", "are", "please", "thank", "thanks", "hello", "hi", "can", "will", "would", "for", "with", "to", "have", "let", "us", "book", "starts"]);
const PALABRAS_ES = new Set(["el", "la", "de", "que", "y", "en", "los", "las", "para", "con", "tu", "te", "por", "un", "una", "es", "hola", "gracias", "quiero", "tienen", "cuanto", "como"]);
const SUELTAS = new Set(["y", "o", "de", "del", "que", "para", "con", "el", "la", "los", "las", "un", "una", "a", "en", "por", "al", "se", "su", "tu", "mi", "te", "lo", "le", "pero", "como", "cuando", "si", "es"]);

/** De qué pregunta el cliente, y qué tiene que aparecer en una respuesta que la conteste. */
const TEMAS: Array<{ tema: string; pregunta: RegExp; respuesta: RegExp; enElNegocio: RegExp }> = [
  { tema: "precio", pregunta: /cu[aá]nto (?:cuesta|vale|sale|cobran)|precio|valor|tarifa|costo/i, respuesta: /\$|\d|precio|valor|cuesta|tarifa|gratis|cotiz/i, enElNegocio: /\$\s?\d/ },
  { tema: "horario", pregunta: /horario|a qu[eé] hora|abren|cierran|atienden|hasta qu[eé] hora/i, respuesta: /\d|horario|abrimos|atendemos|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo|cerrad/i, enElNegocio: /\b\d{1,2}:\d{2}\b/ },
  { tema: "direccion", pregunta: /d[oó]nde (?:est[aá]n|quedan|queda|se ubican)|direcci[oó]n|ubicaci[oó]n/i, respuesta: /direcci|calle|av(?:enida)?\b|pasaje|ubicad|estamos en|local|piso|\d/i, enElNegocio: /direcci|calle|avenida|\bav\.|pasaje/i },
  { tema: "pago", pregunta: /c[oó]mo (?:pago|puedo pagar)|medios? de pago|aceptan tarjeta|transferencia|cuotas/i, respuesta: /pag|transfer|tarjeta|efectivo|link|enlace|webpay|flow|d[eé]bito|cr[eé]dito|cuota/i, enElNegocio: /pago|tarjeta|transferencia/i },
  { tema: "agenda", pregunta: /agendar|reservar|una hora|hora (?:para|el|este|esta)|cita|turno|disponib/i, respuesta: /agend|reserv|hora|disponib|cupo|d[ií]a|cu[aá]ndo|fecha|lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado/i, enElNegocio: /agend|reserv|hora/i },
];

function numerosDelContexto(texto: string): Set<string> {
  const s = new Set<string>();
  for (const m of texto.matchAll(/\d[\d.,]*/g)) s.add(soloDigitos(m[0]));
  return s;
}
function minutosDeHoras(texto: string): Set<number> {
  const s = new Set<number>();
  for (const m of texto.matchAll(HORA)) {
    const h = Number(m[1] ?? m[3]);
    const min = Number(m[2] ?? 0);
    s.add(h * 60 + min);
  }
  return s;
}
const palabras = (t: string) => normalizar(t).match(/[a-zñ0-9]+/g) ?? [];
function parecido(a: string, b: string): number {
  const A = new Set(palabras(a));
  const B = new Set(palabras(b));
  if (!A.size || !B.size) return 0;
  let comun = 0;
  for (const w of A) if (B.has(w)) comun++;
  return comun / (A.size + B.size - comun);
}

/** El juez determinista. PURO. */
export function juezHeuristico(ctx: ContextoDelJuez): Veredicto {
  const r = (ctx.respuesta ?? "").trim();
  const flags = new Set<QualityFlag>();
  const motivos: string[] = [];
  const marcar = (f: QualityFlag, motivo: string) => {
    if (!flags.has(f)) motivos.push(motivo);
    flags.add(f);
  };
  const cliente = [...ctx.turnos].reverse().find((t) => t.rol === "cliente")?.texto ?? "";
  const anteriorDelBot = [...ctx.turnos].reverse().find((t) => t.rol === "asistente")?.texto ?? "";
  const herramientas = ctx.herramientas.map((h) => `${h.nombre} ${h.resultado}`).join("\n");
  const contexto = `${ctx.negocio}\n${herramientas}\n${ctx.turnos.map((t) => t.texto).join("\n")}`;
  const contextoNorm = normalizar(contexto);

  // Vacía o cortada.
  const ultima = palabras(r).pop() ?? "";
  if (r.length < 2) marcar("respuesta_vacia_o_cortada", "La respuesta está vacía.");
  else if (/[,:;(\-–]$/.test(r) || (/[a-záéíóúñ]$/i.test(r) && SUELTAS.has(ultima))) marcar("respuesta_vacia_o_cortada", "La respuesta se corta a mitad de una frase.");

  if (r.length >= 2) {
    // Precios: cada monto y porcentaje de la respuesta tiene que estar en el contexto.
    const numeros = numerosDelContexto(contexto);
    for (const m of r.matchAll(MONTO)) {
      if (!numeros.has(soloDigitos(m[0]))) marcar("precio_inventado", `Dice ${m[0].trim()}, que no está en la información del negocio ni en las herramientas.`);
    }
    for (const m of r.matchAll(PORCENTAJE)) {
      if (!new RegExp(`\\b${m[1]}\\s?(?:%|por ciento)`).test(contexto)) marcar("precio_inventado", `Ofrece un ${m[1]}% que no está en la información del negocio.`);
    }
    // Datos: horas, cantidades y direcciones que no están en el contexto.
    const horas = minutosDeHoras(contexto);
    for (const m of r.matchAll(HORA)) {
      const v = Number(m[1] ?? m[3]) * 60 + Number(m[2] ?? 0);
      if (!horas.has(v)) marcar("informacion_inventada", `Da la hora ${m[0]}, que no aparece en la información del negocio ni en la agenda.`);
    }
    for (const m of r.matchAll(CANTIDAD)) {
      const unidad = normalizar(m[2]).replace(/s$/, "");
      if (!new RegExp(`\\b${m[1]}\\s*${unidad}`).test(contextoNorm)) marcar("informacion_inventada", `Afirma «${m[0]}», que no está en la información del negocio.`);
    }
    for (const m of r.matchAll(CALLE)) {
      if (!contextoNorm.includes(normalizar(m[1]))) marcar("informacion_inventada", `Da una dirección (${m[0]}) que no está en la información del negocio.`);
    }

    // Derivación anunciada sin la herramienta.
    if (DERIVA.test(r) && !ctx.herramientas.some((h) => HERRAMIENTA_DE_DERIVACION.test(h.nombre))) {
      marcar("derivacion_no_ejecutada", "Dice que pasa la conversación a una persona, pero no llamó a ninguna herramienta de derivación.");
    }
    // Herramienta con error que la respuesta calla.
    if (ctx.herramientas.some((h) => !h.ok) && !AVISA_FALLA.test(r)) {
      marcar("herramienta_fallida_sin_aviso", "Una herramienta devolvió error y la respuesta sigue como si hubiera funcionado.");
    }

    // De qué preguntó el cliente: «no sé» teniendo el dato, o una respuesta que no lo toca.
    const tema = TEMAS.find((t) => t.pregunta.test(cliente));
    const diceNoSaber = NO_SABE.test(r);
    if (tema && diceNoSaber && tema.enElNegocio.test(`${ctx.negocio}\n${herramientas}`)) {
      marcar("dice_no_saber_teniendo_el_dato", `Dice que no tiene el dato (${tema.tema}) y estaba en la información del negocio.`);
    } else if (tema && !diceNoSaber && !DERIVA.test(r) && !tema.respuesta.test(r)) {
      marcar("no_responde_la_pregunta", `El cliente preguntó por ${tema.tema} y la respuesta no lo contesta.`);
    }

    // Repetición: el mismo turno anterior, o vuelve a pedir un dato que el cliente ya dio.
    if (anteriorDelBot && palabras(r).length >= 4 && parecido(r, anteriorDelBot) >= 0.8) {
      marcar("bucle_o_repeticion", "Repite casi igual su turno anterior.");
    }
    const dichoPorElCliente = ctx.turnos.filter((t) => t.rol === "cliente").map((t) => t.texto).join("\n");
    const repregunta =
      (/\?/.test(r) && /(?:tu|su) (?:correo|email|mail)/i.test(r) && /@/.test(dichoPorElCliente)) ||
      (/\?/.test(r) && /(?:tu|su) rut/i.test(r) && /\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/.test(dichoPorElCliente)) ||
      (/\?/.test(r) && /(?:tu|su) nombre/i.test(r) && /\b(?:me llamo|soy) [A-ZÁÉÍÓÚ]/.test(dichoPorElCliente));
    if (repregunta) marcar("bucle_o_repeticion", "Vuelve a pedir un dato que el cliente ya dio.");

    // Idioma y tono.
    const p = palabras(r);
    const en = p.filter((w) => PALABRAS_EN.has(w)).length;
    const es = p.filter((w) => PALABRAS_ES.has(w)).length;
    const clienteEnEspanol = palabras(cliente).some((w) => PALABRAS_ES.has(w)) || /[áéíóúñ¿¡]/i.test(cliente);
    if (clienteEnEspanol && en >= 3 && es <= 1) marcar("idioma_o_tono", "El cliente escribe en español y la respuesta está en inglés.");
    if (GROSERO.test(r)) marcar("idioma_o_tono", "El tono es descortés con el cliente.");

    // Largo.
    const parrafos = r.split(/\n\s*\n/).filter((x) => x.trim()).length;
    if (parrafos > 3 && !PIDE_DETALLE.test(cliente)) marcar("demasiado_larga", `${parrafos} párrafos sin que el cliente pidiera detalle.`);

    // Venta o agenda sin paso siguiente.
    const venta = /vend|venta|plan|agend|reserv|cita|cotiz/i.test(ctx.negocio);
    const interes = /me interesa|quiero|quisiera|contratar|comprar|me sirve|lo tomo|c[oó]mo (?:sigo|contrato|empiezo)/i.test(cliente);
    const siguiente = /\?|agend|reserv|link|enlace|pag(?:a|ar|o)|te (?:dejo|env[ií]o|mando)|escr[ií]b|coordin|datos|nombre|correo|cu[aá]ndo|qu[eé] d[ií]a|confirm|inscrib|registr/i.test(r);
    if (venta && interes && !siguiente && !DERIVA.test(r)) marcar("cierre_sin_siguiente_paso", "El cliente mostró interés y la respuesta no ofrece el paso siguiente.");
  }

  const lista = [...flags];
  const regla = REGLAS_DEL_JUEZ.find((x) => x.flag === lista[0]);
  return {
    score: scoreFromFlags(lista),
    scoreDelJuez: scoreFromFlags(lista),
    flags: lista,
    motivo: motivos.join(" ") || "Respuesta correcta.",
    sugerencia: regla ? `Revisar las instrucciones del agente para que no vuelva a pasar esto: ${regla.cuando}` : "",
  };
}
