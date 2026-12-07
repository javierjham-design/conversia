import { describe, expect, it } from "vitest";
import {
  elegirRecarga,
  esLaRecargaDelCliente,
  explicarRecargaInvalida,
  normalizarRecarga,
  planHabilitaRecarga,
  textoDeConsentimiento,
  VERSION_TEXTO_CONSENTIMIENTO,
  type FilaDeRecarga,
} from "./recarga-del-plan.js";

/**
 * CADA PLAN COMPRA SU PROPIA RECARGA, Y NADA MÁS.
 *
 * Con el catálogo v3 las tres recargas son de 400 créditos y lo único que cambia es el precio:
 * $34.990 en el Mensual y el Bimestral, $24.990 en el Trimestral. O sea que un cliente del
 * Mensual que consiga comprar la del Trimestral se lleva **exactamente los mismos 400 créditos
 * por $10.000 menos**, y para intentarlo solo tiene que escribir el código a mano en la API —
 * la pantalla filtra, pero la pantalla no es la que decide.
 *
 * Es el mismo agujero que tuvieron los packs de volumen antes del go-live (los viejos daban
 * crédito a $12,5 contra los $59,5 aprobados), con otra forma. Esta función es la que lo cierra,
 * y vive en `@conversia/agents` porque la misma respuesta la necesitan la compra, el webhook, la
 * pantalla de cobros, la configuración de la recarga automática y el worker que la cobra: cinco
 * sitios que tienen que contestar igual.
 */

const fila = (over: Partial<FilaDeRecarga> = {}): FilaDeRecarga => ({
  code: "conversia-rec-mensual",
  name: "Recarga 400 créditos · Mensual",
  credits: 400,
  priceClp: 34_990,
  priceUsd: 37,
  planCode: "conversia_creditos_base",
  active: true,
  type: "credit",
  ...over,
});

const MENSUAL = fila();
const BIMESTRAL = fila({ code: "conversia-rec-bimestral", planCode: "conversia_creditos_bimestral" });
const TRIMESTRAL = fila({ code: "conversia-rec-trimestral", planCode: "conversia_creditos_trimestral", priceClp: 24_990, priceUsd: 26 });
const TODAS = [MENSUAL, BIMESTRAL, TRIMESTRAL];

describe("elegir la recarga que le toca", () => {
  it("a cada plan, la suya", () => {
    expect(elegirRecarga("conversia_creditos_base", TODAS)?.code).toBe("conversia-rec-mensual");
    expect(elegirRecarga("conversia_creditos_bimestral", TODAS)?.code).toBe("conversia-rec-bimestral");
    expect(elegirRecarga("conversia_creditos_trimestral", TODAS)?.code).toBe("conversia-rec-trimestral");
  });

  it("y con el precio de SU plan, no con el de otro", () => {
    expect(elegirRecarga("conversia_creditos_base", TODAS)?.priceClp).toBe(34_990);
    expect(elegirRecarga("conversia_creditos_trimestral", TODAS)?.priceClp).toBe(24_990);
  });

  it("sin plan (en la prueba) NO hay recarga: ni la primera ni la más barata", () => {
    // Devolver «alguna» es exactamente el agujero. A quien está en la prueba le corresponde
    // contratar un plan, no comprar la recarga de un plan que no tiene.
    expect(elegirRecarga(null, TODAS)).toBeNull();
    expect(elegirRecarga(undefined, TODAS)).toBeNull();
    expect(elegirRecarga("", TODAS)).toBeNull();
  });

  it("un plan sin recarga sembrada tampoco hereda la de otro", () => {
    expect(elegirRecarga("conversia_creditos_semestral", TODAS)).toBeNull();
    expect(elegirRecarga("conversia_creditos_base", [])).toBeNull();
  });

  it("una recarga inactiva no se vende", () => {
    // Apagarla es la forma de retirarla; si se siguiera vendiendo, retirarla no haría nada.
    expect(elegirRecarga("conversia_creditos_base", [fila({ active: false }), BIMESTRAL])).toBeNull();
  });

  it("una fila con precio o créditos en cero no se vende", () => {
    // Precio 0 sería regalar créditos; 0 créditos sería cobrar por nada.
    expect(elegirRecarga("conversia_creditos_base", [fila({ priceClp: 0 })])).toBeNull();
    expect(elegirRecarga("conversia_creditos_base", [fila({ credits: 0 })])).toBeNull();
  });

  it("si por un error de siembra hubiera DOS para el mismo plan, gana la más barata", () => {
    // Ante una ambigüedad de precio, la que no le cobra de más al cliente. Y queda escrito
    // para que quien lo lea sepa que es una decisión y no un azar del orden de la consulta.
    const caraYbarata = [fila({ code: "dup-cara", priceClp: 44_990 }), fila({ code: "dup-barata", priceClp: 29_990 })];
    expect(elegirRecarga("conversia_creditos_base", caraYbarata)?.code).toBe("dup-barata");
  });

  it("los decimales de Prisma llegan como números", () => {
    // `priceClp`/`priceUsd` salen de la base como Decimal; comparar un Decimal con un número
    // con `!==` da siempre distinto, y ahí el guardián del monto rechazaría todo pago válido.
    const r = normalizarRecarga(fila({ priceClp: "34990" as never, priceUsd: "37" as never }));
    expect(r.priceClp).toBe(34_990);
    expect(r.priceUsd).toBe(37);
    expect(typeof r.priceClp).toBe("number");
  });
});

describe("¿es ésta la recarga de este cliente?", () => {
  const mia = elegirRecarga("conversia_creditos_base", TODAS);

  it("la suya, al precio vigente: sí", () => {
    expect(esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", montoClp: 34_990, recarga: mia })).toEqual({ ok: true });
  });

  it("la de OTRO plan: no", () => {
    const r = esLaRecargaDelCliente({ codigo: "conversia-rec-trimestral", montoClp: 24_990, recarga: mia });
    expect(r).toEqual({ ok: false, motivo: "otro_plan" });
  });

  it("sin plan: no, y el mensaje lo manda a contratar uno", () => {
    const r = esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", montoClp: 34_990, recarga: null });
    expect(r).toEqual({ ok: false, motivo: "sin_plan" });
    expect(explicarRecargaInvalida("sin_plan", null)).toContain("plan");
  });

  it("su código pero OTRO monto: no", () => {
    // Un precio que cambió a mitad de checkout, o un monto manipulado. Acreditarlo igual sería
    // regalar créditos o cobrarle de más, y las dos cosas con su consentimiento de otro monto.
    expect(esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", montoClp: 24_990, recarga: mia })).toEqual({
      ok: false,
      motivo: "monto_distinto",
    });
    expect(esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", montoClp: 1, recarga: mia }).ok).toBe(false);
  });

  it("sin monto que comparar, basta el código", () => {
    // Hay caminos donde todavía no hay monto (la pantalla preguntando qué ofrecer).
    expect(esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", recarga: mia })).toEqual({ ok: true });
    expect(esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", montoClp: null, recarga: mia })).toEqual({ ok: true });
  });

  it("un redondeo de un peso no rechaza un pago válido", () => {
    expect(esLaRecargaDelCliente({ codigo: "conversia-rec-mensual", montoClp: 34_990.4, recarga: mia })).toEqual({ ok: true });
  });

  it("el mensaje de «otro plan» dice CUÁL es la suya y cuánto cuesta", () => {
    // Un «no se puede» sin la alternativa deja al cliente escribiendo a soporte.
    const msg = explicarRecargaInvalida("otro_plan", mia);
    expect(msg).toContain("Mensual");
    expect(msg).toContain("34.990");
  });

  it("y el de «monto distinto» aclara que NO se acreditó nada", () => {
    // Lo primero que piensa alguien al ver un error tras pagar es «¿me cobraron?».
    expect(explicarRecargaInvalida("monto_distinto", mia)).toContain("No se acreditó");
  });
});

describe("el texto que el cliente acepta al activar la recarga automática", () => {
  const base = { recarga: { credits: 400, priceClp: 34_990 }, topeClp: 69_980, umbralCreditos: 50 };

  it("habla en castellano: «2 recargas», «1 recarga» — nunca «recarga(s)»", () => {
    const casos: [number, string][] = [
      [1, "Tope: 1 recarga al mes"],
      [2, "Tope: 2 recargas al mes"],
      [10, "Tope: 10 recargas al mes"],
    ];
    for (const [n, esperado] of casos) {
      const t = textoDeConsentimiento({ ...base, recargasDelTope: n });
      expect(t).toContain(esperado);
      expect(t).not.toContain("(s)");
    }
  });

  it("dice las cuatro cosas que hacen explícito el consentimiento: cuándo, cuánto, el tope y que se apaga", () => {
    const t = textoDeConsentimiento({ ...base, recargasDelTope: 2 });
    expect(t).toContain("bajan de 50");
    expect(t).toContain("400 créditos por $34.990");
    expect(t).toContain("($69.980)");
    expect(t).toContain("desactivar");
  });

  it("la versión del texto cambió con la redacción (quien aceptó la anterior aceptó OTRO texto)", () => {
    expect(VERSION_TEXTO_CONSENTIMIENTO).not.toBe("v3-2026-11");
  });
});

describe("planHabilitaRecarga — la recarga solo con el plan contratado Y vigente (dueño, 7-dic)", () => {
  const hoy = new Date("2026-12-07T12:00:00Z");
  const en = (dias: number) => new Date(hoy.getTime() + dias * 86_400_000);

  it.each([
    ["plan activo que cubre hoy", { status: "ACTIVE", periodEnd: en(20) }, true],
    ["plan activo sin fecha de fin (nada que vencer)", { status: "ACTIVE", periodEnd: null }, true],
    ["la fecha llega como texto ISO (JSON)", { status: "ACTIVE", periodEnd: en(5).toISOString() }, true],
    ["EL DEFECTO: plan ACTIVE con el período VENCIDO", { status: "ACTIVE", periodEnd: en(-1) }, false],
    ["vence justo ahora: ya no cubre", { status: "ACTIVE", periodEnd: hoy }, false],
    ["pago atrasado", { status: "PAST_DUE", periodEnd: en(20) }, false],
    ["suspendida", { status: "SUSPENDED", periodEnd: en(20) }, false],
    ["cancelada", { status: "CANCELLED", periodEnd: en(20) }, false],
    ["fecha ilegible", { status: "ACTIVE", periodEnd: "no-es-fecha" }, false],
    ["sin suscripción", null, false],
  ] as const)("%s → %s", (_caso, sub, esperado) => {
    expect(planHabilitaRecarga(sub as never, hoy)).toBe(esperado);
  });

  it("el mensaje al rechazar la compra le dice qué hacer si su plan venció", () => {
    expect(explicarRecargaInvalida("sin_plan", null)).toMatch(/plan vigente/);
    expect(explicarRecargaInvalida("sin_plan", null)).toMatch(/venció, renuévalo/);
  });
});
