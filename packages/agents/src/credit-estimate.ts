/**
 * CRE 3 — EL ESTIMADOR: traducir créditos a algo que el dueño entienda.
 *
 * "Te quedan 1.240 créditos" no le dice nada a nadie. "1.240 créditos ≈ 140 conversaciones
 * ≈ 18 días a tu ritmo" sí. Esta es la pieza que hace esa traducción, y es puramente
 * aritmética: las lecturas de base de datos viven en quien la llama (API y worker), para que
 * las dos superficies usen EXACTAMENTE el mismo cálculo y no se contradigan en pantalla.
 *
 * Dos reglas que importan:
 *
 *  - Con pocas conversaciones propias, el promedio de la org es ruido: una sola conversación
 *    larga con un modelo caro dispara la media y el dueño ve "te quedan 3 conversaciones"
 *    cuando le quedan cien. Por debajo del mínimo se usa el promedio del rubro.
 *  - La estimación se queda CORTA a propósito (redondea los días hacia abajo y las
 *    conversaciones hacia abajo): prometer más días de los que hay es peor que prometer
 *    menos. Que el bot dure más de lo dicho es una buena sorpresa; lo contrario es un bot
 *    que se corta sin aviso.
 */

/** Mínimo de conversaciones propias para fiarse del promedio de la org. */
export const MIN_CONVERSACIONES_PARA_PROMEDIO_PROPIO = 20;

/**
 * Días mínimos de consumo para hablar de un RITMO.
 *
 * Una semana, porque el ritmo de un negocio es semanal: un sábado de barbería no se parece
 * a un lunes, y el promedio de dos días cae del lado que toque. Lo cazó el ensayo del
 * go-live en Docker: una cuenta recién creada, con UNA conversación de un crédito en su
 * primer día, mostraba "≈ 199 días a tu ritmo" —199 créditos a 1 por día—. Es el mismo
 * problema que el mínimo de conversaciones y la regla es la misma: antes de prometer, hay
 * que tener de dónde. Sin la semana no se muestran días; el saldo y las conversaciones sí.
 */
export const MIN_DIAS_PARA_RITMO = 7;

/**
 * Promedio de respaldo cuando no hay datos ni de la org ni del rubro.
 *
 * **MEDIDO, ya no supuesto (29-oct-2026).** Digital-Dent, septiembre-2026: 3.042 respuestas
 * del bot que gastaron IA, repartidas en **727 conversaciones** y 3.172 créditos → **4,36
 * créditos por conversación** (4,18 respuestas por conversación). Se redondea a 4,5 HACIA
 * ARRIBA porque el costo conservador es el alto: así el saldo dura un poco más de lo
 * prometido, nunca menos, que es la misma regla con que se redondean los días.
 *
 * Antes era **9**, sin medición detrás, y eso le decía a cada cliente que su saldo rendía
 * menos de la MITAD de lo que rinde: con 200 créditos de prueba, "≈22 conversaciones" en
 * vez de ≈44. Al lanzar, eso hace parecer el producto el doble de caro de lo que es.
 *
 * Es UNA clínica, así que es un piso razonable y no una verdad universal; en cuanto una org
 * tiene 20 conversaciones propias el estimador usa SU promedio y este número deja de
 * aplicarse. El catálogo (`seeds/creditos-catalogo.json`) repite este valor para calcular
 * equivalencias y hay un test que exige que coincidan.
 */
export const CREDITOS_POR_CONVERSACION_POR_DEFECTO = 4.5;

export interface MuestraDeConsumo {
  /** Conversaciones del período con al menos una respuesta del bot. */
  conversaciones: number;
  /** Créditos debitados en el período. */
  creditos: number;
  /** Días que abarca la muestra (para el ritmo diario). */
  dias: number;
}

export interface EntradaEstimacion {
  /** Créditos disponibles ahora. */
  restantes: number;
  /** Consumo propio de la org en el período (normalmente 30 días). */
  propio: MuestraDeConsumo;
  /**
   * Promedio del rubro, para cuando la org todavía no tiene historia suficiente.
   * `null` = no hay dato del rubro → se usa el de por defecto.
   */
  promedioDelRubro?: number | null;
}

export interface Estimacion {
  restantes: number;
  /** Créditos que cuesta una conversación según la base elegida. */
  creditosPorConversacion: number;
  /** Conversaciones que alcanzan con lo que queda. */
  conversaciones: number;
  /** Días que alcanzan al ritmo observado. `null` = sin ritmo medible todavía. */
  dias: number | null;
  /**
   * Créditos por DÍA al ritmo observado. `null` = sin ritmo medible.
   *
   * Ya se calculaba acá dentro para sacar los días; se devuelve porque el medidor del período
   * lo necesita para proyectar cuánto saldo falta para llegar al fin del período, y
   * recalcularlo afuera es como dos cuentas del mismo hecho empiezan a diferir.
   */
  porDia: number | null;
  /** De dónde salió el promedio: su propio consumo, el del rubro, o el de por defecto. */
  base: "org" | "rubro" | "defecto";
  /** Conversaciones propias que respaldan la estimación (para explicarla). */
  muestra: number;
}

/** Promedio de créditos por conversación de una muestra. 0 conversaciones → null. */
export function promedioPorConversacion(m: MuestraDeConsumo): number | null {
  if (m.conversaciones <= 0 || m.creditos <= 0) return null;
  return m.creditos / m.conversaciones;
}

/**
 * La estimación. Elige la base en este orden: promedio propio (si hay muestra suficiente) →
 * promedio del rubro → valor por defecto.
 */
export function estimarAlcance(input: EntradaEstimacion): Estimacion {
  const restantes = Math.max(0, Math.floor(input.restantes));
  const propio = promedioPorConversacion(input.propio);
  const hayMuestra = input.propio.conversaciones >= MIN_CONVERSACIONES_PARA_PROMEDIO_PROPIO && propio != null;

  let creditosPorConversacion: number;
  let base: Estimacion["base"];
  if (hayMuestra) {
    creditosPorConversacion = propio!;
    base = "org";
  } else if (input.promedioDelRubro && input.promedioDelRubro > 0) {
    creditosPorConversacion = input.promedioDelRubro;
    base = "rubro";
  } else {
    creditosPorConversacion = CREDITOS_POR_CONVERSACION_POR_DEFECTO;
    base = "defecto";
  }

  // Hacia abajo: mejor que el saldo dure más de lo prometido, no menos.
  const conversaciones = Math.floor(restantes / creditosPorConversacion);

  // El ritmo diario SIEMPRE sale del consumo real de la org: el promedio del rubro dice
  // cuánto cuesta una conversación, no cuántas tiene este negocio por día. Sin consumo
  // propio —o con menos de una semana, que no alcanza para un ritmo— se devuelve null en
  // vez de inventar una cifra.
  let dias: number | null = null;
  let porDia: number | null = null;
  if (input.propio.dias >= MIN_DIAS_PARA_RITMO && input.propio.creditos > 0) {
    const ritmo = input.propio.creditos / input.propio.dias;
    if (ritmo > 0) {
      porDia = Math.round(ritmo * 10) / 10;
      dias = Math.floor(restantes / ritmo);
    }
  }

  return {
    restantes,
    creditosPorConversacion: Math.round(creditosPorConversacion * 10) / 10,
    conversaciones,
    dias,
    porDia,
    base,
    muestra: input.propio.conversaciones,
  };
}

/**
 * La frase del medidor, la MISMA en Inicio, Cobros, el copiloto y los avisos: si cada
 * superficie la armara por su cuenta, terminarían diciendo números distintos del mismo
 * saldo y el dueño dejaría de creerle a todas.
 */
export function frasePorSaldo(e: Estimacion): string {
  const n = (x: number) => x.toLocaleString("es-CL");
  if (e.restantes <= 0) return "Sin créditos disponibles";
  const partes = [`${n(e.restantes)} créditos`];
  if (e.conversaciones > 0) partes.push(`≈ ${n(e.conversaciones)} conversaciones`);
  if (e.dias != null && e.dias > 0) partes.push(`≈ ${n(e.dias)} días a tu ritmo`);
  return partes.join(" · ");
}

/** De dónde salió el número, en una línea, para que la estimación no parezca magia. */
export function explicarBase(e: Estimacion): string {
  // «4,5» y no «4.5»: el número se interpolaba crudo y en Chile el punto es separador de MILES,
  // así que «4.5 créditos» se lee como cuatro mil quinientos.
  const cpc = e.creditosPorConversacion.toLocaleString("es-CL", { maximumFractionDigits: 2 });
  switch (e.base) {
    case "org":
      return `Calculado con tus últimas ${e.muestra.toLocaleString("es-CL")} conversaciones: ${cpc} créditos cada una en promedio.`;
    case "rubro":
      return `Estimado con el promedio de negocios como el tuyo (${cpc} créditos por conversación). Cuando tengas ${MIN_CONVERSACIONES_PARA_PROMEDIO_PROPIO} conversaciones lo calculamos con las tuyas.`;
    default:
      return `Estimado con un promedio general (${cpc} créditos por conversación) porque todavía no hay historial.`;
  }
}

/**
 * EL MEDIDOR DEL PERÍODO: «te alcanzan hasta el día 76 de 90».
 *
 * Con el catálogo v3 el cliente paga 30, 60 o 90 días de una vez, así que «te quedan 18 días de
 * saldo» no le dice lo único que quiere saber: si llega al final de lo que ya pagó. Un
 * trimestral con saldo para 40 días está en problemas; un mensual con saldo para 40, no.
 *
 * Pura. Devuelve `null` cuando no hay período que medir (una cuenta sin suscripción todavía) y
 * deja los campos de proyección en `null` cuando no hay ritmo medible, en vez de inventar un
 * número: menos de una semana de consumo no es un ritmo, y una proyección falsa es peor que
 * ninguna porque el cliente decide con ella.
 */
export function ritmoDelPeriodo(input: {
  inicio: Date | null | undefined;
  fin: Date | null | undefined;
  ahora: Date;
  /** Saldo actual de créditos. */
  saldo: number;
  /** Créditos por día al ritmo observado (de `estimarAlcance`), o null. */
  porDia: number | null;
}): {
  inicio: string;
  fin: string;
  diasDelPeriodo: number;
  /** En qué día del período estamos (1 = el primero). */
  diaActual: number;
  diasRestantes: number;
  /** Día del período en que se acaba el saldo al ritmo actual. `null` sin ritmo medible. */
  alcanzaHastaDia: number | null;
  /** Créditos que faltarían para llegar al fin del período. 0 = llega. `null` sin ritmo. */
  faltanProyectados: number | null;
  /** ¿El saldo llega al fin del período? `null` sin ritmo medible. */
  llegaAlFin: boolean | null;
} | null {
  const { inicio, fin, ahora } = input;
  if (!inicio || !fin) return null;
  const DIA = 86_400_000;
  const total = Math.round((fin.getTime() - inicio.getTime()) / DIA);
  // Un período de 0 días (o invertido) es un dato roto: no se mide, no se inventa.
  if (!(total > 0)) return null;

  const transcurridos = Math.floor((ahora.getTime() - inicio.getTime()) / DIA);
  // Acotado a [1, total]: una fecha de inicio en el futuro o un período ya terminado no pueden
  // producir un «día -3 de 90» ni un «día 120 de 90» en la pantalla del cliente.
  const diaActual = Math.min(total, Math.max(1, transcurridos + 1));
  const diasRestantes = Math.max(0, Math.ceil((fin.getTime() - ahora.getTime()) / DIA));

  const comun = {
    inicio: inicio.toISOString(),
    fin: fin.toISOString(),
    diasDelPeriodo: total,
    diaActual,
    diasRestantes,
  };
  const porDia = input.porDia;
  if (!porDia || porDia <= 0) {
    return { ...comun, alcanzaHastaDia: null, faltanProyectados: null, llegaAlFin: null };
  }
  const diasQueAlcanzan = Math.floor(Math.max(0, input.saldo) / porDia);
  const alcanzaHastaDia = Math.min(total, diaActual + diasQueAlcanzan);
  const faltanDias = Math.max(0, diasRestantes - diasQueAlcanzan);
  return {
    ...comun,
    alcanzaHastaDia,
    // Hacia ARRIBA: si falta saldo, es mejor que el cliente compre un poco de más que quedarse
    // corto por un redondeo justo el día que se le acaba.
    faltanProyectados: Math.ceil(faltanDias * porDia),
    llegaAlFin: faltanDias === 0,
  };
}
