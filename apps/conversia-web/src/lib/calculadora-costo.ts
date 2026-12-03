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
 * Créditos que gasta UNA respuesta del asistente, en promedio. MEDIDO, no supuesto:
 *
 *  - Digital-Dent, septiembre de 2026: 3.042 respuestas con IA y 3.172 créditos → 1,04.
 *  - Auditoría del 1-dic-2026 (modelo estándar): 4,47 créditos por conversación y ~4,1
 *    respuestas por conversación (3,89 mensajes del cliente × 1,05 respuestas por mensaje) → 1,09.
 *
 * Una respuesta normal es 1 crédito; las que consultan la agenda o arman un cobro usan un poco
 * más, porque el turno lleva rondas de herramientas. Se usa 1,1 —el borde alto de lo medido— a
 * propósito: si la página promete 380 respuestas y el cliente recibe 360, eso es un reclamo; al
 * revés, es una buena sorpresa.
 */
export const CREDITOS_POR_RESPUESTA = 1.1;

/**
 * LA CALCULADORA DE COSTO de `/precios`. Reglas puras.
 *
 * Contesta la única pregunta que alguien se hace antes de pagar: «con lo que me escriben al
 * día, ¿cuánto me va a costar esto?».
 *
 * ## La unidad es la RESPUESTA DE LA IA, no el cliente
 *
 * Es lo único que se cobra. Las dos versiones anteriores preguntaban por otra cosa y las dos
 * hacían ver el producto más caro de lo que es:
 *
 *  1. Preguntaba por MENSAJES y multiplicaba por los créditos de una CONVERSACIÓN: cuadruplicaba
 *     el consumo de cualquiera.
 *  2. Preguntaba por CLIENTES al día y cobraba cada uno como una conversación completa. Pero
 *     muchos de los que escriben no siguen la conversación, y en una campaña de WhatsApp la
 *     mayoría ni contesta: esos no gastan NADA, porque el asistente no les respondió. Con «9
 *     clientes al día» la página imprimía una cifra que asustaba a quien estaba a punto de pagar,
 *     y la cifra era falsa para casi todos.
 *
 * Contar respuestas de la IA no tiene ese problema: es exactamente lo que se descuenta. Y deja
 * dicha la otra mitad, que vende: los clientes y los contactos no tienen límite.
 *
 * ## Las otras decisiones
 *
 * **Se compara por el período completo, no «al mes».** Se calcula cuántos créditos se gastan
 * DURANTE el período de cada plan y se compara contra lo que ese plan incluye; el «por mes»
 * queda solo como regla de comparación entre períodos distintos.
 *
 * **Si no alcanza, se suma la recarga de ESE plan.** No la más barata del catálogo: cada plan
 * tiene la suya y el servidor rechaza las demás. Ofrecer un total con una recarga que no puede
 * comprar es ofrecer un precio que no existe.
 *
 * **Nada escrito a mano.** Los precios, los créditos y los días salen del catálogo, y dónde
 * arranca y dónde termina el deslizador se deriva del propio catálogo.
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
  /** Respuestas de la IA en el período, con el ritmo declarado. */
  respuestasDelPeriodo: number;
  /** Créditos que gastarían esas respuestas. */
  creditosDelPeriodo: number;
  /** Lo que incluye el plan. */
  creditosIncluidos: number;
  /** Cuántas recargas haría falta comprar para llegar al fin del período. */
  recargas: number;
  /** Precio del plan + las recargas, por el período completo. */
  totalDelPeriodoClp: number;
  /** Equivalente por mes de 30 días, solo para comparar entre períodos distintos. */
  porMesClp: number;
  /** Lo que cuesta cada respuesta de la IA en ese plan. */
  porRespuestaClp: number;
  /** El plan alcanza sin recargar. */
  alcanzaSolo: boolean;
}

/** Cuántos créditos gasta al día un asistente que responde `respuestasPorDia` mensajes. */
export function creditosPorDia(respuestasPorDia: number, creditosPorRespuesta = CREDITOS_POR_RESPUESTA): number {
  const r = Math.max(0, Math.floor(respuestasPorDia));
  return r * creditosPorRespuesta;
}

/**
 * Cuántas respuestas de la IA rinden `creditos`, redondeado HACIA ABAJO a la decena.
 *
 * Es la cifra que va en las tarjetas («400 créditos · ≈ 360 respuestas»). A la decena porque
 * «≈ 363» aparenta una precisión que un promedio no tiene, y hacia abajo por la misma razón que
 * `CREDITOS_POR_RESPUESTA` va en el borde alto: prometer de menos.
 */
export function respuestasDeCreditos(creditos: number, creditosPorRespuesta = CREDITOS_POR_RESPUESTA): number {
  const porResp = creditosPorRespuesta > 0 ? creditosPorRespuesta : CREDITOS_POR_RESPUESTA;
  const n = Math.max(0, creditos) / porResp;
  return n >= 10 ? Math.floor(n / 10) * 10 : Math.floor(n);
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
  respuestasPorDia: number;
  creditosPorRespuesta?: number;
}): CostoDeUnPlan[] {
  const porResp = input.creditosPorRespuesta && input.creditosPorRespuesta > 0 ? input.creditosPorRespuesta : CREDITOS_POR_RESPUESTA;
  const porDia = creditosPorDia(input.respuestasPorDia, porResp);
  return input.planes.map((p) => {
    const creditosDelPeriodo = Math.round(porDia * p.periodDays);
    const faltan = Math.max(0, creditosDelPeriodo - p.creditos);
    // Sin recarga declarada no se puede completar el período: se informa 0 recargas y el total
    // del plan solo. Inventar una recarga daría un precio que el cliente no puede pagar.
    const recargas = faltan > 0 && p.recarga && p.recarga.credits > 0 ? Math.ceil(faltan / p.recarga.credits) : 0;
    const totalDelPeriodoClp = p.priceClp + recargas * (p.recarga?.priceClp ?? 0);
    const respuestasDelPeriodo = Math.max(1, Math.round(Math.max(0, Math.floor(input.respuestasPorDia)) * p.periodDays));
    return {
      code: p.code,
      name: p.name,
      periodDays: p.periodDays,
      respuestasDelPeriodo,
      creditosDelPeriodo,
      creditosIncluidos: p.creditos,
      recargas,
      totalDelPeriodoClp,
      // 30 días, no «un mes»: el mes calendario tiene 28, 30 o 31 y el período no sigue el
      // calendario. Con 30 fijos, los tres planes se comparan con la misma regla.
      porMesClp: Math.round((totalDelPeriodoClp / p.periodDays) * 30),
      porRespuestaClp: Math.round(totalDelPeriodoClp / respuestasDelPeriodo),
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
 * Dónde ARRANCA el deslizador: las respuestas al día que cubren los créditos incluidos del plan
 * de período más corto, redondeadas HACIA ABAJO.
 *
 * Es el volumen para el que está hecho el precio de la vitrina, así que la primera cifra que
 * alguien ve es el precio del plan y no el de un plan más una recarga. Hacia abajo a propósito:
 * un redondeo hacia arriba abriría la página con una recarga completa sumada por una fracción.
 *
 * Mínimo 1: un deslizador que arranca en 0 muestra el costo de alguien que no necesita esto.
 */
export function arranqueDelDeslizador(planes: PlanParaCalcular[], creditosPorRespuesta = CREDITOS_POR_RESPUESTA): number {
  const porResp = creditosPorRespuesta > 0 ? creditosPorRespuesta : CREDITOS_POR_RESPUESTA;
  const corto = [...planes].filter((p) => p.periodDays > 0 && p.creditos > 0).sort((a, b) => a.periodDays - b.periodDays)[0];
  if (!corto) return 1;
  return Math.max(1, Math.floor(corto.creditos / porResp / corto.periodDays));
}

/**
 * Hasta dónde llega el deslizador: CINCO veces el arranque.
 *
 * Arriba de ese volumen el plan de autoservicio ya no es la respuesta —hay que mirar el tope de
 * la recarga automática y cuántas de esas conversaciones conviene que atienda una persona—, y la
 * pantalla lo dice en vez de imprimir un total de seis cifras.
 */
export function topeDelDeslizador(planes: PlanParaCalcular[], creditosPorRespuesta = CREDITOS_POR_RESPUESTA): number {
  return arranqueDelDeslizador(planes, creditosPorRespuesta) * 5;
}

/** El aviso que acompaña a cualquier cifra de la calculadora. Es un estimado y hay que decirlo. */
export const AVISO_DEL_ESTIMADO =
  "Es un estimado: una respuesta normal es 1 crédito, y las que consultan la agenda o arman un cobro usan un poco más.";
