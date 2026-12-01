import { describe, expect, it } from "vitest";
import {
  DIAS_DE_AVISO_DE_RENOVACION,
  avisarRenovacionProxima,
  decidirAvisoDeRenovacion,
  montoLegible,
  type PuertoDeAviso,
  type SuscripcionPorRenovar,
} from "./renovacion-aviso";

/**
 * EL AVISO DE RENOVACIÓN.
 *
 * Con el catálogo v3 el cliente paga por adelantado 30, 60 o 90 días y la renovación automática
 * queda activada al pagar. Un cargo de $74.990 que aparece en la tarjeta tres meses después sin
 * anuncio es un cargo que el cliente desconoce: lo reclama al banco, y un contracargo cuesta más
 * que el cobro.
 *
 * Lo que se prueba acá son las cuatro formas en que un aviso así sale mal:
 *
 *   1. **Que no llegue.** Avisar a 9 días y medio tiene que contar como «10 días», no como 9.
 *   2. **Que llegue de más.** El tick corre cada quince minutos: sin memoria, el cliente
 *      recibiría 960 avisos en los diez días. La memoria es la FECHA de renovación, no un sí/no.
 *   3. **Que diga algo falso.** A quien ya canceló no se le anuncia un cobro; a quien está en
 *      impago tampoco (ese tiene su propio camino); y el monto es el que se va a cobrar.
 *   4. **Que se repita el período siguiente.** Al cambiar la fecha de renovación, vuelve a
 *      avisar solo, sin que nadie limpie nada.
 */

const DIA = 86_400_000;
const AHORA = new Date("2026-12-01T12:00:00.000Z");
const enDias = (d: number) => new Date(AHORA.getTime() + d * DIA);

const base = {
  estado: "ACTIVE",
  cancelAtPeriodEnd: false,
  periodEnd: enDias(5),
  now: AHORA,
  avisadoPara: null as string | null,
};

describe("a quién se le avisa", () => {
  it("dentro de la ventana de diez días: se avisa", () => {
    for (const d of [1, 5, 9, 10]) {
      const r = decidirAvisoDeRenovacion({ ...base, periodEnd: enDias(d) });
      expect(r.decision, `a ${d} días`).toBe("avisar");
      expect(r.diasRestantes).toBe(d);
    }
  });

  it("a nueve días y medio faltan DIEZ días, no nueve", () => {
    // Redondear hacia abajo dejaba el aviso del último día diciendo «faltan 0 días», y uno a
    // 9,5 días fuera de la ventana por media jornada.
    const r = decidirAvisoDeRenovacion({ ...base, periodEnd: new Date(AHORA.getTime() + 9.5 * DIA) });
    expect(r.decision).toBe("avisar");
    expect(r.diasRestantes).toBe(10);
  });

  it("más lejos que la ventana: todavía no", () => {
    // Avisar con dos meses de antelación es avisar para que se olvide.
    const r = decidirAvisoDeRenovacion({ ...base, periodEnd: enDias(11) });
    expect(r.decision).toBe("muy_pronto");
    expect(r.diasRestantes).toBe(11);
  });

  it("el período ya venció: lo que corresponde es el cobro, no el aviso", () => {
    expect(decidirAvisoDeRenovacion({ ...base, periodEnd: enDias(-1) }).decision).toBe("ya_vencio");
    expect(decidirAvisoDeRenovacion({ ...base, periodEnd: AHORA }).decision).toBe("ya_vencio");
  });

  it("a quien YA CANCELÓ no se le anuncia un cobro", () => {
    // Sería decirle que le vamos a cobrar algo que pidió que no le cobráramos.
    expect(decidirAvisoDeRenovacion({ ...base, cancelAtPeriodEnd: true }).decision).toBe("cancelada");
  });

  it("en impago NO se avisa: ese cliente tiene su propio camino", () => {
    // PAST_DUE ya recibe los avisos de cobro rechazado. Sumarle «te vamos a cobrar en 10 días»
    // mientras le está fallando la tarjeta es ruido que tapa el mensaje que sí importa.
    for (const estado of ["PAST_DUE", "SUSPENDED", "CANCELED", "TRIALING"]) {
      expect(decidirAvisoDeRenovacion({ ...base, estado }).decision, estado).toBe("no_vigente");
    }
  });

  it("sin fecha de fin de período no hay nada que anunciar", () => {
    expect(decidirAvisoDeRenovacion({ ...base, periodEnd: null }).decision).toBe("sin_periodo");
  });

  it("ya avisado para ESTA fecha: no se repite", () => {
    const periodEnd = enDias(5);
    const r = decidirAvisoDeRenovacion({ ...base, periodEnd, avisadoPara: periodEnd.toISOString() });
    expect(r.decision).toBe("ya_avisado");
  });

  it("avisado para OTRA fecha: el período siguiente vuelve a avisar solo", () => {
    // Es la razón de guardar la fecha y no un booleano: nadie tiene que limpiar la marca al
    // renovar, la invalida el propio dato.
    const r = decidirAvisoDeRenovacion({ ...base, periodEnd: enDias(5), avisadoPara: enDias(-85).toISOString() });
    expect(r.decision).toBe("avisar");
  });
});

describe("el ciclo completo", () => {
  function puertoFalso(subs: SuscripcionPorRenovar[], marcas: Record<string, string> = {}) {
    const avisos: Array<{ org: string; datos: Record<string, string | number | null> }> = [];
    const port: PuertoDeAviso = {
      listar: async () => subs,
      avisadoPara: async (org) => marcas[org] ?? null,
      marcarAvisado: async (org, iso) => {
        marcas[org] = iso;
      },
      avisar: async (org, datos) => {
        avisos.push({ org, datos });
      },
    };
    return { port, avisos, marcas };
  }

  const sub = (over: Partial<SuscripcionPorRenovar> = {}): SuscripcionPorRenovar => ({
    organizationId: "org1",
    estado: "ACTIVE",
    cancelAtPeriodEnd: false,
    periodEnd: enDias(5),
    amount: 74_990,
    currency: "CLP",
    subject: "Plan Trimestral (mensual)",
    ...over,
  });

  it("avisa una vez y deja la marca con la fecha de renovación", async () => {
    const { port, avisos, marcas } = puertoFalso([sub()]);
    const r = await avisarRenovacionProxima(port, AHORA);
    expect(r.avisadas).toBe(1);
    expect(avisos).toHaveLength(1);
    expect(avisos[0].datos).toMatchObject({ dias: 5, fecha: "2026-12-06", monto: "$74.990" });
    expect(marcas.org1).toBe(enDias(5).toISOString());
  });

  it("el tick siguiente NO vuelve a avisar", async () => {
    // El tick corre cada quince minutos: sin esto son 960 avisos en diez días.
    const { port, avisos } = puertoFalso([sub()]);
    await avisarRenovacionProxima(port, AHORA);
    await avisarRenovacionProxima(port, new Date(AHORA.getTime() + 15 * 60_000));
    await avisarRenovacionProxima(port, new Date(AHORA.getTime() + 30 * 60_000));
    expect(avisos).toHaveLength(1);
  });

  it("al cambiar el período vuelve a avisar, sin limpiar nada", async () => {
    const marcas: Record<string, string> = {};
    const primero = puertoFalso([sub()], marcas);
    await avisarRenovacionProxima(primero.port, AHORA);
    expect(primero.avisos).toHaveLength(1);
    // Se renovó: la fecha de fin es otra, y la marca vieja ya no coincide.
    const segundo = puertoFalso([sub({ periodEnd: enDias(95) })], marcas);
    const masTarde = new Date(AHORA.getTime() + 90 * DIA);
    await avisarRenovacionProxima(segundo.port, masTarde);
    expect(segundo.avisos).toHaveLength(1);
    expect(segundo.avisos[0].datos).toMatchObject({ dias: 5 });
  });

  it("cuenta por qué se saltó cada una (un tick silencioso no es lo mismo que uno vacío)", async () => {
    const { port, avisos } = puertoFalso([
      sub({ organizationId: "a", periodEnd: enDias(60) }),
      sub({ organizationId: "b", cancelAtPeriodEnd: true }),
      sub({ organizationId: "c", estado: "PAST_DUE" }),
      sub({ organizationId: "d" }),
    ]);
    const r = await avisarRenovacionProxima(port, AHORA);
    expect(r.avisadas).toBe(1);
    expect(avisos.map((a) => a.org)).toEqual(["d"]);
    expect(r.motivos).toEqual({ muy_pronto: 1, cancelada: 1, no_vigente: 1, avisar: 1 });
  });

  it("si el aviso falla, NO se reintenta cada quince minutos", async () => {
    // Se marca antes de avisar a propósito. De los dos errores posibles —que el cliente se
    // quede sin el aviso una vez, o que lo reciba 960 veces— el silencioso hace menos daño.
    const marcas: Record<string, string> = {};
    const port: PuertoDeAviso = {
      listar: async () => [sub()],
      avisadoPara: async (org) => marcas[org] ?? null,
      marcarAvisado: async (org, iso) => {
        marcas[org] = iso;
      },
      avisar: async () => {
        throw new Error("la cola de avisos no responde");
      },
    };
    const r = await avisarRenovacionProxima(port, AHORA);
    expect(r.avisadas).toBe(1); // se contó como intentado
    expect(marcas.org1).toBe(enDias(5).toISOString());
    const segundo = await avisarRenovacionProxima(port, new Date(AHORA.getTime() + 15 * 60_000));
    expect(segundo.motivos.ya_avisado).toBe(1);
  });

  it("el monto se anuncia en la moneda de la cuenta", () => {
    expect(montoLegible(74_990, "CLP")).toBe("$74.990");
    expect(montoLegible(79, "USD")).toBe("79 USD");
    // Redondea: media unidad de más en un aviso de cobro se lee como un error.
    expect(montoLegible(74_990.4, "CLP")).toBe("$74.990");
  });

  it("la ventana son DIEZ días, y está en una sola constante", () => {
    expect(DIAS_DE_AVISO_DE_RENOVACION).toBe(10);
    const justo = decidirAvisoDeRenovacion({ ...base, periodEnd: enDias(DIAS_DE_AVISO_DE_RENOVACION) });
    const unoMas = decidirAvisoDeRenovacion({ ...base, periodEnd: enDias(DIAS_DE_AVISO_DE_RENOVACION + 1) });
    expect(justo.decision).toBe("avisar");
    expect(unoMas.decision).toBe("muy_pronto");
  });
});
