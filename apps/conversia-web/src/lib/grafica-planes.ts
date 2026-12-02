/**
 * LA COMPARACIÓN QUE SE PUEDE DIBUJAR: los mismos días, pagados de tres formas.
 *
 * Comparar tres planes de 30, 60 y 90 días con tres precios distintos no se puede hacer de
 * cabeza, y el "por mes equivalente" obliga a confiar en una división que el visitante no ve.
 * Sobre un horizonte donde los tres se compran ENTEROS, en cambio, la comparación es una resta:
 * seis mensuales, tres bimestrales o dos trimestrales, y cuánto cuesta cada camino.
 *
 * El horizonte es el **mínimo común múltiplo** de los períodos del catálogo, no un número
 * escrito a mano: con 30/60/90 da 180 días, y si el dueño cambiara los períodos la gráfica lo
 * sigue sola. Fraccionar no es opción — "1,5 bimestrales" es un carro de compras que no existe
 * y un total que nadie puede pagar.
 */

export interface PlanParaGrafica {
  code: string;
  name: string;
  priceClp: number;
  periodDays: number;
  destacado?: boolean;
}

export interface FilaDeLaGrafica {
  code: string;
  name: string;
  /** Cuántas veces hay que comprar ESE plan para cubrir el horizonte. */
  compras: number;
  precioClp: number;
  totalClp: number;
  /** 0..100, contra el total más caro. Es el largo de la barra. */
  pct: number;
  /** Lo que se ahorra frente a cubrir el mismo tiempo con el plan mensual, o `null`. */
  ahorroClp: number | null;
  destacado: boolean;
}

export interface Comparacion {
  /** Días que cubre la comparación. */
  dias: number;
  /** Los mismos días en meses de 30. */
  meses: number;
  filas: FilaDeLaGrafica[];
}

/** Máximo común divisor. */
function mcd(a: number, b: number): number {
  return b === 0 ? a : mcd(b, a % b);
}

/** Mínimo común múltiplo de los períodos. 0 si no hay ninguno utilizable. */
export function horizonteComun(periodos: number[]): number {
  const limpios = periodos.filter((d) => Number.isInteger(d) && d > 0);
  if (limpios.length === 0) return 0;
  return limpios.reduce((a, b) => (a * b) / mcd(a, b));
}

/**
 * Un año es el techo del horizonte.
 *
 * Con períodos que no encajan entre sí (28 y 90, por ejemplo) el mínimo común múltiplo se
 * dispara a miles de días, y "lo que pagarías en 1.260 días" no le dice nada a nadie. Antes que
 * dibujar eso, no se dibuja: la función devuelve `null` y la página no pinta la gráfica.
 */
export const HORIZONTE_MAXIMO_DIAS = 366;

/** La comparación lista para dibujar, o `null` si no hay nada honesto que mostrar. */
export function comparacionEnElHorizonte(planes: PlanParaGrafica[]): Comparacion | null {
  const utiles = planes.filter((p) => p && p.priceClp > 0 && Number.isInteger(p.periodDays) && p.periodDays > 0);
  if (utiles.length < 2) return null;
  const dias = horizonteComun(utiles.map((p) => p.periodDays));
  if (dias <= 0 || dias > HORIZONTE_MAXIMO_DIAS) return null;

  const base = utiles.map((p) => ({ plan: p, compras: dias / p.periodDays }));
  const totales = base.map(({ plan, compras }) => compras * plan.priceClp);
  const mayor = Math.max(...totales);
  // El plan de referencia es el de período más corto: es contra el que se mide el ahorro en
  // las tarjetas, y tienen que contar la misma historia.
  const referencia = [...base].sort((a, b) => a.plan.periodDays - b.plan.periodDays)[0]!;
  const totalReferencia = referencia.compras * referencia.plan.priceClp;

  return {
    dias,
    meses: Math.round(dias / 30),
    filas: base.map(({ plan, compras }) => {
      const totalClp = compras * plan.priceClp;
      const ahorro = totalReferencia - totalClp;
      return {
        code: plan.code,
        name: plan.name,
        compras,
        precioClp: plan.priceClp,
        totalClp,
        pct: mayor > 0 ? Math.round((totalClp / mayor) * 100) : 0,
        // Igual que en las tarjetas: un ahorro que no existe no se anuncia. El bimestral sale
        // $30 MÁS caro que seis mensuales y un "ahorras -$30" es peor que no decir nada.
        ahorroClp: ahorro > 0 ? ahorro : null,
        destacado: plan.destacado === true,
      };
    }),
  };
}
