/**
 * Créditos que consume UNA conversación, según la fórmula vigente.
 *
 * Es el mismo valor de `CREDITOS_POR_CONVERSACION` en `@conversia/agents`. Está
 * copiado porque esta app se despliega aparte y no depende de los paquetes del monorepo (igual
 * que `precios-respaldo.ts`), y hay una prueba que compara las dos cifras: si la fórmula cambia
 * y esta copia no, la calculadora empieza a mentir sin que nada falle.
 */
export const CREDITOS_POR_CONVERSACION = 4.5;

/**
 * Mensajes que escribe un cliente DENTRO de una misma conversación. MEDIDO en producción
 * (2-dic-2026, ventana de 90 días): 8.253 mensajes entrantes de clientes en 2.124
 * conversaciones → 3,89; y 1,05 respuestas del asistente por cada mensaje entrante.
 *
 * No es un detalle de redacción, es la UNIDAD de la calculadora. Lo que se cobra es la
 * conversación —4,5 créditos, que son ~4 respuestas—, así que un mensaje suelto cuesta cerca de
 * 1 crédito, no 4,5. La primera versión preguntaba «¿cuántos MENSAJES recibes al día?» y
 * multiplicaba la respuesta por los créditos de una CONVERSACIÓN: cuadruplicaba el consumo de
 * cualquiera. Con 5 mensajes al día —un negocio chico— la página declaraba que el plan Mensual
 * no alcanzaba y le sumaba una recarga: $69.980 escritos justo debajo de tres tarjetas que
 * anuncian $34.990. El producto no es caro; la pregunta estaba en la unidad equivocada.
 *
 * Sirve para traducirle el número a quien cuenta mensajes y no clientes, que es el único uso
 * que tiene: la aritmética del cobro NO pasa por acá.
 */
export const MENSAJES_POR_CONVERSACION = 3.9;

/**
 * LA CALCULADORA DE COSTO de `/precios`. Reglas puras.
 *
 * Contesta la única pregunta que alguien se hace antes de pagar: «con los clientes que me
 * escriben al día, ¿cuánto me va a costar esto?». Hasta ahora había que adivinarlo, y adivinar
 * de menos es perder al cliente el primer mes —cuando se le acaban los créditos a mitad del
 * período y siente que lo que compró no alcanzaba—, mientras adivinar de más es no vender.
 *
 * ## Las cuatro decisiones que importan
 *
 * **Se pregunta por CONVERSACIONES, no por mensajes.** Es la unidad que se cobra y la misma en
 * la que hablan las tarjetas («≈ 88 conversaciones»). Ver `MENSAJES_POR_CONVERSACION`: mezclar
 * las dos unidades fue el defecto que hacía ver el producto cuatro veces más caro de lo que es.
 *
 * **Se compara por el período completo, no «al mes».** Con planes de 30, 60 y 90 días, hablar
 * de «al mes» obliga a dividir el trimestral por tres, y eso no es lo que se cobra ni cuándo se
 * cobra. Se calcula cuántos créditos consume el cliente DURANTE el período de cada plan y se
 * compara contra lo que ese plan incluye; el «por mes» queda solo como regla de comparación.
 *
 * **Si no alcanza, se suma la recarga de ESE plan.** No la más barata del catálogo: cada plan
 * tiene la suya y el servidor rechaza las demás. Ofrecer un total con una recarga que no puede
 * comprar es ofrecer un precio que no existe.
 *
 * **Nada escrito a mano.** Los precios, los créditos y los días salen del catálogo; los
 * créditos por conversación, de la fórmula vigente; y dónde arranca y dónde termina el
 * deslizador se derivan del propio catálogo. Un número copiado acá se desincroniza y la
 * calculadora miente con total seguridad.
 */

/** Un plan del catálogo, con lo que la calculadora necesita de él. */
export interface PlanParaCalcular {
  code: string;
  name: string;
  priceClp: number;
  /** Días del período (30 / 60 / 90). */
  periodDays: number;
  /** Créditos que incluye el período. */
  creditos: number;
  /** La recarga DE ESTE plan. Sin ella no se puede completar un período que no alcanza. */
  recarga: { code: string; credits: number; priceClp: number } | null;
}

export interface CostoDeUnPlan {
  code: string;
  name: string;
  periodDays: number;
  /** Créditos que consumiría en el período, con el ritmo declarado. */
  creditosDelPeriodo: number;
  /** Lo que incluye el plan. */
  creditosIncluidos: number;
  /** Cuántas recargas haría falta comprar para llegar al fin del período. */
  recargas: number;
  /** Precio del plan + las recargas, por el período completo. */
  totalDelPeriodoClp: number;
  /** Equivalente por mes de 30 días, solo para comparar entre períodos distintos. */
  porMesClp: number;
  /** Lo que le costaría cada conversación atendida. */
  porConversacionClp: number;
  /** El plan alcanza sin recargar. */
  alcanzaSolo: boolean;
}

/** Cuántos créditos consume al día quien atiende `conversacionesPorDia` conversaciones. */
export function creditosPorDia(conversacionesPorDia: number, creditosPorConversacion = CREDITOS_POR_CONVERSACION): number {
  const c = Math.max(0, Math.floor(conversacionesPorDia));
  // Lo que se cobra es la CONVERSACIÓN: toda la atención a un cliente dentro de 24 horas, con
  // los mensajes que haga falta. Es el mismo supuesto que usa el medidor del panel.
  return c * creditosPorConversacion;
}

/**
 * A cuántas conversaciones equivalen `mensajesPorDia` mensajes de clientes.
 *
 * Es la traducción para quien cuenta mensajes, no para el cobro. Redondea al entero más cercano
 * pero nunca a cero si hay algún mensaje: «me escriben 2 al día» no es «no me escribe nadie».
 */
export function conversacionesDeMensajes(mensajesPorDia: number): number {
  const m = Math.max(0, mensajesPorDia);
  if (m === 0) return 0;
  return Math.max(1, Math.round(m / MENSAJES_POR_CONVERSACION));
}

/**
 * Lo que costaría cada plan del catálogo con ese ritmo. PURA.
 *
 * Devuelve los planes en el orden recibido; quien llama decide cuál destacar. No se elige «el
 * mejor» acá a propósito: eso depende de si el cliente quiere pagar menos hoy o menos por mes, y
 * es una decisión suya.
 */
export function costoPorPlan(input: {
  planes: PlanParaCalcular[];
  conversacionesPorDia: number;
  creditosPorConversacion?: number;
}): CostoDeUnPlan[] {
  const porConv = input.creditosPorConversacion && input.creditosPorConversacion > 0 ? input.creditosPorConversacion : CREDITOS_POR_CONVERSACION;
  const porDia = creditosPorDia(input.conversacionesPorDia, porConv);
  return input.planes.map((p) => {
    const creditosDelPeriodo = Math.round(porDia * p.periodDays);
    const faltan = Math.max(0, creditosDelPeriodo - p.creditos);
    // Sin recarga declarada no se puede completar el período: se informa 0 recargas y el total
    // del plan solo. Inventar una recarga daría un precio que el cliente no puede pagar.
    const recargas = faltan > 0 && p.recarga && p.recarga.credits > 0 ? Math.ceil(faltan / p.recarga.credits) : 0;
    const totalDelPeriodoClp = p.priceClp + recargas * (p.recarga?.priceClp ?? 0);
    const conversacionesDelPeriodo = Math.max(1, Math.round(input.conversacionesPorDia * p.periodDays));
    return {
      code: p.code,
      name: p.name,
      periodDays: p.periodDays,
      creditosDelPeriodo,
      creditosIncluidos: p.creditos,
      recargas,
      totalDelPeriodoClp,
      // 30 días, no «un mes»: el mes calendario tiene 28, 30 o 31 y el período no sigue el
      // calendario. Con 30 fijos, los tres planes se comparan con la misma regla.
      porMesClp: Math.round((totalDelPeriodoClp / p.periodDays) * 30),
      porConversacionClp: Math.round(totalDelPeriodoClp / conversacionesDelPeriodo),
      // «Alcanza solo» es que los créditos INCLUIDOS cubran el período, no que no haya recarga
      // que vender. Atado a `recargas === 0`, un plan sin recarga declarada —que por definición
      // no puede completar el período— se reportaba como suficiente, y el cliente compraba algo
      // que se le iba a acabar antes de terminar lo que pagó.
      alcanzaSolo: faltan === 0,
    };
  });
}

/**
 * El plan que sale más barato POR MES con ese ritmo, para sugerirlo.
 *
 * `null` con la lista vacía. Ante un empate gana el de período más corto: compromete menos plata
 * del cliente por el mismo costo mensual, y esa es la elección prudente cuando da lo mismo.
 */
export function planSugerido(costos: CostoDeUnPlan[]): CostoDeUnPlan | null {
  if (costos.length === 0) return null;
  return [...costos].sort((a, b) => a.porMesClp - b.porMesClp || a.periodDays - b.periodDays)[0]!;
}

/**
 * Dónde ARRANCA el deslizador: las conversaciones al día que cubren los créditos incluidos del
 * plan de período más corto, redondeadas HACIA ABAJO.
 *
 * Es el volumen para el que está hecho el precio de la vitrina, así que la primera cifra que
 * alguien ve es el precio del plan y no el de un plan más una recarga. Hacia abajo y no al
 * entero más cercano a propósito: el Mensual rinde 2,96 conversaciones al día y con 3 se queda
 * corto por CINCO créditos, o sea que arrancar en 3 abriría la página con una recarga completa
 * sumada por un redondeo.
 *
 * Mínimo 1: un deslizador que arranca en 0 muestra el costo de alguien que no necesita esto.
 */
export function arranqueDelDeslizador(planes: PlanParaCalcular[], creditosPorConversacion = CREDITOS_POR_CONVERSACION): number {
  const porConv = creditosPorConversacion > 0 ? creditosPorConversacion : CREDITOS_POR_CONVERSACION;
  const corto = [...planes].filter((p) => p.periodDays > 0 && p.creditos > 0).sort((a, b) => a.periodDays - b.periodDays)[0];
  if (!corto) return 1;
  return Math.max(1, Math.floor(corto.creditos / porConv / corto.periodDays));
}

/**
 * Hasta dónde llega el deslizador: CINCO veces el arranque.
 *
 * Arriba de ese volumen el plan de autoservicio ya no es la respuesta —hay que mirar el tope de
 * la recarga automática, el modelo de IA y cuántas de esas conversaciones conviene que atienda
 * una persona—, y la pantalla lo dice en vez de imprimir un total de seis cifras. Un deslizador
 * que llega hasta donde ya no vendemos es una página que se encarga sola de asustar.
 */
export function topeDelDeslizador(planes: PlanParaCalcular[], creditosPorConversacion = CREDITOS_POR_CONVERSACION): number {
  return arranqueDelDeslizador(planes, creditosPorConversacion) * 5;
}

/** El aviso que acompaña a cualquier cifra de la calculadora. Es un estimado y hay que decirlo. */
export const AVISO_DEL_ESTIMADO = "Es un estimado: depende de cuánto conversen tus clientes.";
