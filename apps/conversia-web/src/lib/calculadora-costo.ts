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
 * M3.7 — LA CALCULADORA DE COSTO. Reglas puras.
 *
 * Contesta la única pregunta que alguien se hace antes de pagar: «con los mensajes que recibo al
 * día, ¿cuánto me va a costar esto?». Hasta ahora había que adivinarlo, y adivinar de menos es
 * perder al cliente el primer mes —cuando se le acaban los créditos a mitad del período y siente
 * que lo que compró no alcanzaba—, mientras adivinar de más es no vender.
 *
 * ## Las tres decisiones que importan
 *
 * **Se compara por el período completo, no «al mes».** Con planes de 30, 60 y 90 días, hablar de
 * «al mes» obliga a dividir el trimestral por tres, y eso no es lo que se cobra ni cuando se
 * cobra. Se calcula cuántos créditos consume el cliente DURANTE el período de cada plan y se
 * compara contra lo que ese plan incluye.
 *
 * **Si no alcanza, se suma la recarga de ESE plan.** No la más barata del catálogo: cada plan
 * tiene la suya y el servidor rechaza las demás. Ofrecer un total con una recarga que no puede
 * comprar es ofrecer un precio que no existe.
 *
 * **Nada escrito a mano.** Los precios, los créditos y los días salen del catálogo; los créditos
 * por conversación, de la fórmula vigente. Un número copiado acá se desincroniza del catálogo y
 * la calculadora miente con total seguridad.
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

/** Cuántos créditos consume al día quien recibe `mensajesPorDia` mensajes de clientes. */
export function creditosPorDia(mensajesPorDia: number, creditosPorConversacion = CREDITOS_POR_CONVERSACION): number {
  const m = Math.max(0, Math.floor(mensajesPorDia));
  // Un mensaje de un cliente abre (o continúa) UNA conversación, y lo que se cobra es la
  // conversación. Es el mismo supuesto que usa el medidor del panel.
  return m * creditosPorConversacion;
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
  mensajesPorDia: number;
  creditosPorConversacion?: number;
}): CostoDeUnPlan[] {
  const porConv = input.creditosPorConversacion && input.creditosPorConversacion > 0 ? input.creditosPorConversacion : CREDITOS_POR_CONVERSACION;
  const porDia = creditosPorDia(input.mensajesPorDia, porConv);
  return input.planes.map((p) => {
    const creditosDelPeriodo = Math.round(porDia * p.periodDays);
    const faltan = Math.max(0, creditosDelPeriodo - p.creditos);
    // Sin recarga declarada no se puede completar el período: se informa 0 recargas y el total
    // del plan solo. Inventar una recarga daría un precio que el cliente no puede pagar.
    const recargas = faltan > 0 && p.recarga && p.recarga.credits > 0 ? Math.ceil(faltan / p.recarga.credits) : 0;
    const totalDelPeriodoClp = p.priceClp + recargas * (p.recarga?.priceClp ?? 0);
    const conversacionesDelPeriodo = Math.max(1, Math.round(input.mensajesPorDia * p.periodDays));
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

/** El aviso que acompaña a cualquier cifra de la calculadora. Es un estimado y hay que decirlo. */
export const AVISO_DEL_ESTIMADO = "Es un estimado: depende de cuánto conversen tus clientes.";
