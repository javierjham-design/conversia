import { costoFijoDelPeriodo, gananciaSobreCostoPct, netoSinIva, type SupuestosDeCosto } from "./pack-margen.js";

/**
 * ¿SE RECUPERA LA PAUTA DE META? — las cohortes del catálogo v3.
 *
 * Es la pregunta que motivó todo el catálogo v3: un cliente cuesta ~$45.000 en publicidad, y con
 * un plan mensual de $24.990 el primer pago dejaba $15.918 de ganancia — o sea que la pauta se
 * recuperaba al tercer mes, si el cliente llegaba. Por eso el trimestral prepagado es el plan por
 * defecto: separa el primer pago del precio mensual.
 *
 * Esto es lo que dice si eso funcionó. Y no es una curiosidad: la regla de los 14 días del plan
 * de anuncios —cuánto se puede gastar por cliente antes de parar una campaña— sale de estos
 * números. Una campaña que se evalúa con el ingreso BRUTO parece rentable hasta que llega la
 * factura de los créditos.
 *
 * ## Por qué la cuenta vive acá, pura
 *
 * Porque es la misma cuenta del test del catálogo y de la pantalla de paquetes del Super Admin:
 * neto de IVA, menos los créditos consumidos, menos la comisión de la pasarela, menos el fijo por
 * MES de servicio. Si el informe la recalculara por su cuenta, el dueño tendría dos verdades sobre
 * su propio margen y no sabría a cuál creerle. Se reutilizan `gananciaSobreCostoPct` y
 * `costoFijoDelPeriodo` de `pack-margen.ts`, que son las que ya usan el test y el endpoint.
 *
 * Y es pura para poder probarla con cohortes inventadas: el margen por cohorte es un número que
 * nadie va a verificar a mano, así que tiene que estar verificado acá.
 */

/** Un pago de PLAN confirmado. Uno por período cobrado, sea el primero o una renovación. */
export interface PagoDeCohorte {
  /** Mes del pago, `YYYY-MM`. */
  mes: string;
  planCode: string;
  planName: string;
  /** Días del período que se pagó (30/60/90). De acá sale el fijo: uno por mes de servicio. */
  periodDays: number;
  /** Créditos que el plan entrega por ese pago. */
  creditosIncluidos: number;
  /** Lo cobrado, con IVA incluido. */
  montoClp: number;
  /** `false` = es el PRIMER pago de ese cliente (lo que la pauta tiene que recuperar). */
  esRenovacion: boolean;
}

/** Una recarga comprada (manual o automática). */
export interface RecargaDeCohorte {
  mes: string;
  organizationId: string;
  montoClp: number;
  creditos: number;
}

/** Estado actual de una organización que paga con créditos. */
export interface OrgDeCohorte {
  organizationId: string;
  /** Plan vigente, o `null` si ya no tiene. */
  planCode: string | null;
  recargaAutomatica: boolean;
  /** `true` si su período terminó y volvió a pagar; `false` si terminó y no. `null` = todavía no vence. */
  renovo: boolean | null;
}

export interface MesDeCohorte {
  mes: string;
  /** Pagos de plan del mes (primeros + renovaciones). */
  pagos: number;
  /** Primeros pagos: los que la publicidad tiene que recuperar. */
  primerosPagos: number;
  /** Ingreso de planes, con IVA. */
  ingresoPlanesClp: number;
  /** Ingreso de recargas, con IVA. */
  ingresoRecargasClp: number;
  /** Lo que de verdad queda después de créditos, pasarela y fijo. */
  gananciaClp: number;
  /** Ganancia sobre costo, en %. Es la misma métrica del piso de 300%. */
  gananciaPct: number;
  /** Cuántos pagos por plan, y qué parte del total es cada uno. */
  porPlan: Array<{ planCode: string; planName: string; pagos: number; ingresoClp: number; pctDePagos: number }>;
  /** Qué parte de los pagos del mes fue del plan DESTACADO (el trimestral). */
  pctTrimestral: number;
  /** Ganancia media por PRIMER pago: contra esto se mide el costo de adquisición. */
  gananciaPorPrimerPagoClp: number | null;
}

export interface ResumenDeCohortes {
  meses: MesDeCohorte[];
  /** % de orgs con plan vigente que tienen la recarga automática encendida. */
  recargaAutomaticaPct: number;
  /** Recargas por organización en el período mirado (media entre las que compraron al menos una). */
  recargasPorOrg: number;
  retencion: { renovaron: number; noRenovaron: number; pct: number | null };
}

const mesesDe = (periodDays: number) => Math.max(1, periodDays) / 30;

/** Ganancia en PESOS de un pago de plan: neto de IVA menos créditos, pasarela y fijo por mes. */
export function gananciaDeUnPago(p: PagoDeCohorte, s: SupuestosDeCosto): number {
  const costo =
    p.creditosIncluidos * s.costoPorCreditoClp +
    p.montoClp * (s.comisionFlowPct / 100) +
    costoFijoDelPeriodo(s, p.periodDays);
  return netoSinIva(p.montoClp, s.ivaPct) - costo;
}

/** Ganancia en PESOS de una recarga: no carga fijo (el cliente ya lo paga en su plan). */
export function gananciaDeUnaRecarga(r: RecargaDeCohorte, s: SupuestosDeCosto): number {
  const costo = r.creditos * s.costoPorCreditoClp + r.montoClp * (s.comisionFlowPct / 100);
  return netoSinIva(r.montoClp, s.ivaPct) - costo;
}

/**
 * El informe. PURO.
 *
 * `planDestacado` se recibe en vez de deducirse del período más largo: cuál plan se destaca es un
 * dato del catálogo que el dueño puede cambiar sin desplegar, y el informe tiene que seguirlo.
 */
export function resumirCohortes(input: {
  pagos: PagoDeCohorte[];
  recargas: RecargaDeCohorte[];
  orgs: OrgDeCohorte[];
  s: SupuestosDeCosto;
  planDestacado?: string | null;
}): ResumenDeCohortes {
  const { s } = input;
  const porMes = new Map<string, { pagos: PagoDeCohorte[]; recargas: RecargaDeCohorte[] }>();
  for (const p of input.pagos) {
    if (!porMes.has(p.mes)) porMes.set(p.mes, { pagos: [], recargas: [] });
    porMes.get(p.mes)!.pagos.push(p);
  }
  for (const r of input.recargas) {
    if (!porMes.has(r.mes)) porMes.set(r.mes, { pagos: [], recargas: [] });
    porMes.get(r.mes)!.recargas.push(r);
  }

  const meses: MesDeCohorte[] = [...porMes.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([mes, { pagos, recargas }]) => {
      const ingresoPlanesClp = pagos.reduce((a, p) => a + p.montoClp, 0);
      const ingresoRecargasClp = recargas.reduce((a, r) => a + r.montoClp, 0);
      const gananciaClp =
        pagos.reduce((a, p) => a + gananciaDeUnPago(p, s), 0) + recargas.reduce((a, r) => a + gananciaDeUnaRecarga(r, s), 0);
      // El costo total del mes se deriva del ingreso y la ganancia: así el % no puede diferir de
      // los pesos que se muestran al lado, que es lo primero que alguien compara.
      const netoTotal = netoSinIva(ingresoPlanesClp + ingresoRecargasClp, s.ivaPct);
      const costoTotal = netoTotal - gananciaClp;
      const gananciaPct = costoTotal > 0 ? (gananciaClp / costoTotal) * 100 : 0;

      const agrupado = new Map<string, { planName: string; pagos: number; ingresoClp: number }>();
      for (const p of pagos) {
        const g = agrupado.get(p.planCode) ?? { planName: p.planName, pagos: 0, ingresoClp: 0 };
        g.pagos++;
        g.ingresoClp += p.montoClp;
        agrupado.set(p.planCode, g);
      }
      const primeros = pagos.filter((p) => !p.esRenovacion);
      const gananciaPrimeros = primeros.reduce((a, p) => a + gananciaDeUnPago(p, s), 0);
      const destacado = input.planDestacado ? (agrupado.get(input.planDestacado)?.pagos ?? 0) : 0;

      return {
        mes,
        pagos: pagos.length,
        primerosPagos: primeros.length,
        ingresoPlanesClp: Math.round(ingresoPlanesClp),
        ingresoRecargasClp: Math.round(ingresoRecargasClp),
        gananciaClp: Math.round(gananciaClp),
        gananciaPct: Math.round(gananciaPct * 10) / 10,
        porPlan: [...agrupado.entries()]
          .map(([planCode, g]) => ({
            planCode,
            planName: g.planName,
            pagos: g.pagos,
            ingresoClp: Math.round(g.ingresoClp),
            pctDePagos: pagos.length ? Math.round((g.pagos / pagos.length) * 1000) / 10 : 0,
          }))
          .sort((a, b) => b.pagos - a.pagos),
        pctTrimestral: pagos.length ? Math.round((destacado / pagos.length) * 1000) / 10 : 0,
        // Es el número contra el que se compara el costo de adquisición. `null` si no hubo
        // primeros pagos: un 0 ahí se leería como «la publicidad no deja nada».
        gananciaPorPrimerPagoClp: primeros.length ? Math.round(gananciaPrimeros / primeros.length) : null,
      };
    });

  const conPlan = input.orgs.filter((o) => o.planCode);
  const conRecargaAuto = conPlan.filter((o) => o.recargaAutomatica).length;
  const compraron = new Set(input.recargas.map((r) => r.organizationId));
  const renovaron = input.orgs.filter((o) => o.renovo === true).length;
  const noRenovaron = input.orgs.filter((o) => o.renovo === false).length;

  return {
    meses,
    recargaAutomaticaPct: conPlan.length ? Math.round((conRecargaAuto / conPlan.length) * 1000) / 10 : 0,
    // Media entre las que COMPRARON al menos una: el promedio sobre todas las orgs diluye el dato
    // con quienes nunca necesitaron recargar y hace parecer que nadie recarga.
    recargasPorOrg: compraron.size ? Math.round((input.recargas.length / compraron.size) * 10) / 10 : 0,
    retencion: {
      renovaron,
      noRenovaron,
      // `null` cuando ningún período venció todavía: un 0% ahí diría que nadie renueva, que es lo
      // contrario de «todavía no se sabe».
      pct: renovaron + noRenovaron > 0 ? Math.round((renovaron / (renovaron + noRenovaron)) * 1000) / 10 : null,
    },
  };
}

/**
 * ¿Se recupera la pauta con el primer pago? Es la pregunta del §1 en una línea.
 *
 * `costoPorClienteClp` es lo que cuesta traer un cliente (la pauta dividida por los que
 * convirtieron). Devuelve cuánto sobra o falta, y en cuántos períodos se recupera.
 */
export function recuperacionDeLaPauta(input: {
  gananciaPorPrimerPagoClp: number;
  costoPorClienteClp: number;
}): { sobraClp: number; seRecuperaEnElPrimerPago: boolean; periodosParaRecuperar: number | null } {
  const sobra = input.gananciaPorPrimerPagoClp - input.costoPorClienteClp;
  return {
    sobraClp: Math.round(sobra),
    seRecuperaEnElPrimerPago: sobra >= 0,
    // Sin ganancia por pago no se recupera nunca, y decir «en 0 períodos» sería al revés.
    periodosParaRecuperar:
      input.gananciaPorPrimerPagoClp > 0 ? Math.ceil(input.costoPorClienteClp / input.gananciaPorPrimerPagoClp) : null,
  };
}

/** Margen de un pago, en % — el mismo criterio del piso de 300%, para la fila del informe. */
export function margenDeUnPagoPct(p: PagoDeCohorte, s: SupuestosDeCosto): number {
  return gananciaSobreCostoPct({
    precioClp: p.montoClp,
    creditos: p.creditosIncluidos,
    costoFijoClp: costoFijoDelPeriodo(s, p.periodDays),
    s,
  });
}

/** Meses de servicio que cubre un período. Expuesto para el informe y las pruebas. */
export { mesesDe as mesesDelPeriodo };
