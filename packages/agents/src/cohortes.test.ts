import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  gananciaDeUnPago,
  gananciaDeUnaRecarga,
  margenDeUnPagoPct,
  recuperacionDeLaPauta,
  resumirCohortes,
  type OrgDeCohorte,
  type PagoDeCohorte,
  type RecargaDeCohorte,
} from "./cohortes.js";
import type { SupuestosDeCosto } from "./pack-margen.js";

/**
 * ¿SE RECUPERA LA PAUTA DE META?
 *
 * Es la pregunta que motivó el catálogo v3 entero: un cliente cuesta ~$45.000 en publicidad, y con
 * el mensual de $24.990 el primer pago dejaba ~$15.900 — la pauta se recuperaba al tercer mes, si
 * el cliente llegaba hasta ahí. El trimestral prepagado existe para cambiar eso.
 *
 * Este informe es lo que dice si funcionó, y de él sale la regla de cuánto se puede gastar por
 * cliente antes de parar una campaña. O sea que un error acá no se ve: se ve tres meses después,
 * en la cuenta del banco. Nadie va a verificar a mano el margen por cohorte, así que tiene que
 * estar verificado acá.
 *
 * Los supuestos se leen del MISMO `seeds/creditos-catalogo.json` que usan el test del catálogo y
 * la pantalla de paquetes: si el informe usara otros, el dueño tendría dos verdades sobre su
 * propio margen y no sabría a cuál creerle.
 */

const catalogo = JSON.parse(
  readFileSync(join(__dirname, "..", "..", "database", "seeds", "creditos-catalogo.json"), "utf-8"),
) as { supuestos: SupuestosDeCosto & { creditosPorConversacion: number }; planes: Array<{ code: string; name: string; priceClp: number; creditos: number; periodoDias?: number; destacado?: boolean }> };

const S: SupuestosDeCosto = catalogo.supuestos;
const plan = (code: string) => catalogo.planes.find((p) => p.code === code)!;
const MENSUAL = plan("conversia_creditos_base");
const TRIMESTRAL = plan("conversia_creditos_trimestral");

const pago = (over: Partial<PagoDeCohorte> = {}): PagoDeCohorte => ({
  mes: "2026-12",
  planCode: MENSUAL.code,
  planName: MENSUAL.name,
  periodDays: MENSUAL.periodoDias ?? 30,
  creditosIncluidos: MENSUAL.creditos,
  montoClp: MENSUAL.priceClp,
  esRenovacion: false,
  ...over,
});
const pagoTrimestral = (over: Partial<PagoDeCohorte> = {}): PagoDeCohorte =>
  pago({
    planCode: TRIMESTRAL.code,
    planName: TRIMESTRAL.name,
    periodDays: TRIMESTRAL.periodoDias ?? 90,
    creditosIncluidos: TRIMESTRAL.creditos,
    montoClp: TRIMESTRAL.priceClp,
    ...over,
  });

describe("la ganancia de un pago usa LA MISMA cuenta que el piso del catálogo", () => {
  it("el margen por pago coincide con `gananciaSobreCostoPct`", () => {
    // Si se separaran, el informe diría que el trimestral deja un margen y el test del catálogo
    // otro, para el mismo pago.
    expect(Math.round(margenDeUnPagoPct(pago(), S))).toBe(418);
    expect(Math.round(margenDeUnPagoPct(pagoTrimestral(), S))).toBe(297);
  });

  it("el fijo se cobra por MES de servicio, no una vez por pago", () => {
    // Un trimestral carga tres meses de fijo. Contándolo una vez, el informe mostraría ~$10.500
    // de ganancia de más por cada trimestral vendido — y con eso se decide cuánto gastar en
    // publicidad.
    const bien = gananciaDeUnPago(pagoTrimestral(), S);
    const malMedido = gananciaDeUnPago({ ...pagoTrimestral(), periodDays: 30 }, S);
    expect(Math.round(malMedido - bien)).toBe(S.costoFijoPorClienteClp * 2);
  });

  it("una recarga NO carga fijo: el cliente ya lo paga en su plan", () => {
    const r: RecargaDeCohorte = { mes: "2026-12", organizationId: "o1", montoClp: 24_990, creditos: 400 };
    const g = gananciaDeUnaRecarga(r, S);
    // 21.000 neto − 840 de créditos − 952 de pasarela = 19.208
    expect(Math.round(g)).toBe(19_208);
  });
});

describe("el informe por mes", () => {
  it("agrupa por plan y dice qué parte fue del destacado", () => {
    const r = resumirCohortes({
      pagos: [pagoTrimestral(), pagoTrimestral(), pago(), pagoTrimestral()],
      recargas: [],
      orgs: [],
      s: S,
      planDestacado: TRIMESTRAL.code,
    });
    const m = r.meses[0];
    expect(m.pagos).toBe(4);
    expect(m.pctTrimestral).toBe(75);
    expect(m.porPlan[0]).toMatchObject({ planCode: TRIMESTRAL.code, pagos: 3, pctDePagos: 75 });
    expect(m.porPlan[1]).toMatchObject({ planCode: MENSUAL.code, pagos: 1, pctDePagos: 25 });
  });

  it("el plan destacado sale del CATÁLOGO, no del período más largo", () => {
    // El dueño puede cambiar cuál se destaca sin desplegar. Si el informe lo dedujera, seguiría
    // midiendo el trimestral después de que él destacara otro.
    const r = resumirCohortes({ pagos: [pagoTrimestral(), pago()], recargas: [], orgs: [], s: S, planDestacado: MENSUAL.code });
    expect(r.meses[0].pctTrimestral).toBe(50);
    const sinDestacado = resumirCohortes({ pagos: [pagoTrimestral(), pago()], recargas: [], orgs: [], s: S });
    expect(sinDestacado.meses[0].pctTrimestral).toBe(0);
  });

  it("separa PRIMEROS pagos de renovaciones: la pauta solo recupera los primeros", () => {
    const r = resumirCohortes({
      pagos: [pago(), pago({ esRenovacion: true }), pago({ esRenovacion: true })],
      recargas: [],
      orgs: [],
      s: S,
    });
    expect(r.meses[0].pagos).toBe(3);
    expect(r.meses[0].primerosPagos).toBe(1);
  });

  it("la ganancia por primer pago es la cifra contra la que se mide la publicidad", () => {
    const r = resumirCohortes({ pagos: [pagoTrimestral()], recargas: [], orgs: [], s: S });
    // Trimestral: 63.017 neto − 2.520 créditos − 2.857 pasarela − 10.500 fijo×3 = 47.140
    expect(r.meses[0].gananciaPorPrimerPagoClp).toBe(47_140);
  });

  it("sin primeros pagos devuelve `null`, no 0", () => {
    // Un 0 se leería como «la publicidad no deja nada», que es lo contrario de «este mes no hubo
    // clientes nuevos».
    const r = resumirCohortes({ pagos: [pago({ esRenovacion: true })], recargas: [], orgs: [], s: S });
    expect(r.meses[0].gananciaPorPrimerPagoClp).toBeNull();
  });

  it("el % de ganancia es coherente con los pesos que muestra al lado", () => {
    // Es lo primero que alguien compara. Si el % se calculara con otra base, el informe se
    // contradiría consigo mismo en la misma fila.
    const r = resumirCohortes({
      pagos: [pagoTrimestral(), pago()],
      recargas: [{ mes: "2026-12", organizationId: "o1", montoClp: 24_990, creditos: 400 }],
      orgs: [],
      s: S,
    });
    const m = r.meses[0];
    const neto = (m.ingresoPlanesClp + m.ingresoRecargasClp) / (1 + S.ivaPct / 100);
    const costo = neto - m.gananciaClp;
    // El % es ganancia sobre COSTO, el mismo criterio del piso de 300% — no un margen sobre el
    // ingreso. Son dos cifras distintas y confundirlas es lo que hace que un informe diga 79%
    // donde el catálogo dice 418%.
    expect((m.gananciaClp / costo) * 100).toBeCloseTo(m.gananciaPct, 0);
    expect(m.gananciaPct).toBeGreaterThan(100);
  });

  it("los meses salen ordenados y se juntan pagos con recargas del mismo mes", () => {
    const r = resumirCohortes({
      pagos: [pago({ mes: "2027-01" }), pago({ mes: "2026-11" })],
      recargas: [{ mes: "2026-12", organizationId: "o1", montoClp: 24_990, creditos: 400 }],
      orgs: [],
      s: S,
    });
    expect(r.meses.map((m) => m.mes)).toEqual(["2026-11", "2026-12", "2027-01"]);
    // El mes que solo tuvo recargas también aparece: si se omitiera, su ingreso se perdería.
    expect(r.meses[1].pagos).toBe(0);
    expect(r.meses[1].ingresoRecargasClp).toBe(24_990);
  });

  it("sin nada que informar no inventa un mes vacío", () => {
    expect(resumirCohortes({ pagos: [], recargas: [], orgs: [], s: S }).meses).toEqual([]);
  });
});

describe("recarga automática, recargas por org y retención", () => {
  const org = (over: Partial<OrgDeCohorte> = {}): OrgDeCohorte => ({
    organizationId: "o1",
    planCode: MENSUAL.code,
    recargaAutomatica: false,
    renovo: null,
    ...over,
  });

  it("el % de recarga automática se mide sobre las orgs CON plan", () => {
    // Incluir a las que están en la prueba —que no pueden tener recarga— hundiría el número y
    // haría parecer que nadie la activa.
    const r = resumirCohortes({
      pagos: [],
      recargas: [],
      orgs: [
        org({ organizationId: "a", recargaAutomatica: true }),
        org({ organizationId: "b", recargaAutomatica: false }),
        org({ organizationId: "c", planCode: null, recargaAutomatica: false }),
      ],
      s: S,
    });
    expect(r.recargaAutomaticaPct).toBe(50);
  });

  it("las recargas por org promedian entre las que COMPRARON al menos una", () => {
    // El promedio sobre todas diluye el dato con quienes nunca necesitaron recargar.
    const recargas: RecargaDeCohorte[] = [
      { mes: "2026-12", organizationId: "a", montoClp: 24_990, creditos: 400 },
      { mes: "2026-12", organizationId: "a", montoClp: 24_990, creditos: 400 },
      { mes: "2026-12", organizationId: "a", montoClp: 24_990, creditos: 400 },
      { mes: "2026-12", organizationId: "b", montoClp: 24_990, creditos: 400 },
    ];
    const r = resumirCohortes({ pagos: [], recargas, orgs: [org({ organizationId: "a" }), org({ organizationId: "b" }), org({ organizationId: "c" })], s: S });
    expect(r.recargasPorOrg).toBe(2); // 4 recargas entre 2 orgs que compraron
  });

  it("la retención cuenta solo períodos que YA vencieron", () => {
    const r = resumirCohortes({
      pagos: [],
      recargas: [],
      orgs: [org({ renovo: true }), org({ renovo: true }), org({ renovo: false }), org({ renovo: null })],
      s: S,
    });
    expect(r.retencion).toEqual({ renovaron: 2, noRenovaron: 1, pct: 66.7 });
  });

  it("sin períodos vencidos la retención es `null`, no 0%", () => {
    // Un 0% diría que nadie renueva; la verdad es que todavía no se sabe.
    const r = resumirCohortes({ pagos: [], recargas: [], orgs: [org({ renovo: null })], s: S });
    expect(r.retencion.pct).toBeNull();
  });
});

describe("la pregunta del §1: ¿se recupera la pauta con el primer pago?", () => {
  const COSTO_POR_CLIENTE = 45_000;

  it("con el MENSUAL viejo de $24.990 NO se recuperaba", () => {
    // Es el cálculo que motivó el catálogo v3: $15.918 de ganancia contra $45.000 de pauta.
    const viejo = pago({ montoClp: 24_990, creditosIncluidos: 300, periodDays: 30 });
    const g = gananciaDeUnPago(viejo, S);
    expect(Math.round(g)).toBe(15_918);
    const r = recuperacionDeLaPauta({ gananciaPorPrimerPagoClp: Math.round(g), costoPorClienteClp: COSTO_POR_CLIENTE });
    expect(r.seRecuperaEnElPrimerPago).toBe(false);
    expect(r.periodosParaRecuperar).toBe(3); // tres meses, si el cliente llega
  });

  it("con el TRIMESTRAL sí: el primer pago cubre la pauta", () => {
    const g = gananciaDeUnPago(pagoTrimestral(), S);
    const r = recuperacionDeLaPauta({ gananciaPorPrimerPagoClp: Math.round(g), costoPorClienteClp: COSTO_POR_CLIENTE });
    expect(r.seRecuperaEnElPrimerPago).toBe(true);
    expect(r.sobraClp).toBe(2_140);
    expect(r.periodosParaRecuperar).toBe(1);
  });

  it("y el mensual NUEVO de $34.990 tampoco alcanza solo", () => {
    // Subir el mensual no resolvía el problema: es lo que dice el §1 y conviene tenerlo medido.
    const g = gananciaDeUnPago(pago(), S);
    const r = recuperacionDeLaPauta({ gananciaPorPrimerPagoClp: Math.round(g), costoPorClienteClp: COSTO_POR_CLIENTE });
    expect(r.seRecuperaEnElPrimerPago).toBe(false);
    expect(r.periodosParaRecuperar).toBe(2);
  });

  it("sin ganancia por pago no se recupera NUNCA, y lo dice con `null`", () => {
    // «En 0 períodos» se leería al revés: como que se recupera de inmediato.
    const r = recuperacionDeLaPauta({ gananciaPorPrimerPagoClp: 0, costoPorClienteClp: COSTO_POR_CLIENTE });
    expect(r.periodosParaRecuperar).toBeNull();
    expect(r.seRecuperaEnElPrimerPago).toBe(false);
  });
});
