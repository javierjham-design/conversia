import { describe, expect, it } from "vitest";
import {
  avisarCambioDePrecio,
  componerAviso,
  leerAgendado,
  type CambioAgendado,
  type PlanDelAviso,
  type PuertoCambioDePrecio,
} from "./cambio-precio-aviso";
import type { DatosDeAviso } from "./renovacion-aviso";

/**
 * EL AVISO DE QUE SUBE EL PRECIO.
 *
 * `planes-v3-migrar.mjs` le quita el precio sellado a un cliente del Base viejo ($24.990 / 300
 * créditos) para que su próxima renovación se cobre al precio vigente del Mensual ($34.990 /
 * 400), y deja el aviso agendado en `settings.v3PriceChange`. Este módulo lo manda.
 *
 * Las tres formas en que esto sale mal:
 *
 *   1. **Que el mensaje salga roto.** La plantilla tiene un hueco `{alternativa}` que se rellena
 *      con la frase entera o con nada. Repartido en cuatro huecos, el día que no haya plan
 *      destacado el cliente leería «pasarte al {planAlternativo}» tal cual — ya pasó con otro
 *      aviso.
 *   2. **Que no salga.** La marca se borra solo DESPUÉS de mandarlo, y si falta un dato se deja
 *      el pendiente a la vista en vez de limpiarlo en silencio.
 *   3. **Que mande al cliente a lo peor.** La alternativa solo se ofrece si de verdad sale más
 *      barata por crédito.
 */

const PLAN_MENSUAL: PlanDelAviso = { name: "Mensual", priceClp: 34_990, creditos: 400, periodDays: 30 };
const PLAN_TRIMESTRAL: PlanDelAviso = { name: "Trimestral", priceClp: 74_990, creditos: 1200, periodDays: 90 };
const AGENDADO: CambioAgendado = { organizationId: "org1", fecha: "2027-01-15", montoViejoClp: 24_990 };

describe("leer lo que agendó el script", () => {
  it("lee un pendiente bien formado", () => {
    const r = leerAgendado("org1", { v3PriceChange: { pendiente: true, fecha: "2027-01-15", montoViejoClp: 24990 } });
    expect(r).toEqual({ organizationId: "org1", fecha: "2027-01-15", montoViejoClp: 24990 });
  });

  it("sin nada agendado no inventa un aviso", () => {
    expect(leerAgendado("org1", {})).toBeNull();
    expect(leerAgendado("org1", null)).toBeNull();
    expect(leerAgendado("org1", { v3PriceChange: { pendiente: false, fecha: "2027-01-15", montoViejoClp: 24990 } })).toBeNull();
  });

  it("un dato a medias NO se manda: el cliente leería un hueco", () => {
    const malos = [
      { pendiente: true, fecha: "2027-01-15" },
      { pendiente: true, fecha: "15-01-2027", montoViejoClp: 24990 },
      { pendiente: true, fecha: "2027-01-15", montoViejoClp: 0 },
      { pendiente: true, fecha: "2027-01-15", montoViejoClp: "mucho" },
      { pendiente: true, montoViejoClp: 24990 },
    ];
    for (const v3PriceChange of malos) {
      expect(leerAgendado("org1", { v3PriceChange }), JSON.stringify(v3PriceChange)).toBeNull();
    }
  });
});

describe("armar el mensaje", () => {
  it("dice el precio nuevo, el viejo y lo que incluye", () => {
    const d = componerAviso({ agendado: AGENDADO, plan: PLAN_MENSUAL, alternativa: PLAN_TRIMESTRAL })!;
    expect(d).toMatchObject({
      fecha: "2027-01-15",
      plan: "Mensual",
      montoNuevo: "$34.990",
      montoViejo: "$24.990",
      creditos: 400,
    });
  });

  it("ofrece el trimestral, que sale más barato por crédito", () => {
    // $74.990/1.200 = $62,5 por crédito contra $87,5 del mensual.
    const d = componerAviso({ agendado: AGENDADO, plan: PLAN_MENSUAL, alternativa: PLAN_TRIMESTRAL })!;
    expect(d.alternativa).toContain("Trimestral");
    expect(d.alternativa).toContain("$74.990");
    expect(d.alternativa).toContain("1.200 créditos");
    expect(d.alternativa).toContain("90 días");
    // Termina en espacio: la plantilla la pega con la frase siguiente.
    expect(String(d.alternativa).endsWith(" ")).toBe(true);
  });

  it("sin alternativa el mensaje sigue siendo correcto, no queda un hueco", () => {
    const d = componerAviso({ agendado: AGENDADO, plan: PLAN_MENSUAL, alternativa: null })!;
    expect(d.alternativa).toBe("");
    // Y ningún otro valor queda vacío o nulo: eso es lo que sale literal en pantalla.
    for (const [k, v] of Object.entries(d)) {
      if (k === "alternativa") continue;
      expect(v, `${k} llegó vacío`).not.toBe("");
      expect(v, `${k} llegó nulo`).not.toBeNull();
    }
  });

  it("NO ofrece una alternativa que sale más CARA por crédito", () => {
    // Mandar al cliente a lo peor con la excusa de darle opciones.
    const caro: PlanDelAviso = { name: "Carísimo", priceClp: 200_000, creditos: 400, periodDays: 90 };
    const d = componerAviso({ agendado: AGENDADO, plan: PLAN_MENSUAL, alternativa: caro })!;
    expect(d.alternativa).toBe("");
  });

  it("tampoco ofrece una alternativa con datos imposibles", () => {
    for (const alternativa of [
      { name: "X", priceClp: 0, creditos: 400, periodDays: 90 },
      { name: "X", priceClp: 74_990, creditos: 0, periodDays: 90 },
    ] as PlanDelAviso[]) {
      expect(componerAviso({ agendado: AGENDADO, plan: PLAN_MENSUAL, alternativa })!.alternativa).toBe("");
    }
  });

  it("sin el plan nuevo NO hay aviso que mandar", () => {
    // Un aviso de cambio de precio sin el precio nuevo no informa nada y sí asusta.
    expect(componerAviso({ agendado: AGENDADO, plan: null, alternativa: PLAN_TRIMESTRAL })).toBeNull();
    expect(componerAviso({ agendado: AGENDADO, plan: { ...PLAN_MENSUAL, priceClp: 0 }, alternativa: null })).toBeNull();
    expect(componerAviso({ agendado: AGENDADO, plan: { ...PLAN_MENSUAL, creditos: 0 }, alternativa: null })).toBeNull();
  });
});

describe("el ciclo", () => {
  function puerto(over: Partial<PuertoCambioDePrecio> = {}) {
    const avisos: Array<{ org: string; datos: DatosDeAviso }> = [];
    const limpiadas: string[] = [];
    const port: PuertoCambioDePrecio = {
      listar: async () => [AGENDADO],
      planDe: async () => PLAN_MENSUAL,
      alternativa: async () => PLAN_TRIMESTRAL,
      avisar: async (org, datos) => {
        avisos.push({ org, datos });
      },
      limpiar: async (org) => {
        limpiadas.push(org);
      },
      ...over,
    };
    return { port, avisos, limpiadas };
  }

  it("manda el aviso y limpia la marca", async () => {
    const { port, avisos, limpiadas } = puerto();
    const r = await avisarCambioDePrecio(port);
    expect(r).toEqual({ avisadas: 1, sinDatos: 0 });
    expect(avisos).toHaveLength(1);
    expect(limpiadas).toEqual(["org1"]);
  });

  it("sin pendientes no consulta nada más", async () => {
    let consultoAlternativa = false;
    const { port } = puerto({
      listar: async () => [],
      alternativa: async () => {
        consultoAlternativa = true;
        return PLAN_TRIMESTRAL;
      },
    });
    expect(await avisarCambioDePrecio(port)).toEqual({ avisadas: 0, sinDatos: 0 });
    expect(consultoAlternativa).toBe(false);
  });

  it("si falta el plan, deja el pendiente A LA VISTA en vez de borrarlo", async () => {
    // Borrar la marca sin avisar sería perder el aviso para siempre y en silencio.
    const { port, avisos, limpiadas } = puerto({ planDe: async () => null });
    const r = await avisarCambioDePrecio(port);
    expect(r).toEqual({ avisadas: 0, sinDatos: 1 });
    expect(avisos).toHaveLength(0);
    expect(limpiadas).toEqual([]);
  });

  it("si el aviso falla, la marca NO se limpia y el tick siguiente reintenta", async () => {
    // Al contrario que el aviso de renovación: este anuncia una subida que YA se aplicó en la
    // base, así que de los dos errores el peor es que no llegue.
    const { port, limpiadas } = puerto({
      avisar: async () => {
        throw new Error("la cola no responde");
      },
    });
    await expect(avisarCambioDePrecio(port)).rejects.toThrow("la cola no responde");
    expect(limpiadas).toEqual([]);
  });

  it("la alternativa se consulta UNA vez para todos", async () => {
    let veces = 0;
    const { port, avisos } = puerto({
      listar: async () => [
        AGENDADO,
        { ...AGENDADO, organizationId: "org2" },
        { ...AGENDADO, organizationId: "org3" },
      ],
      alternativa: async () => {
        veces++;
        return PLAN_TRIMESTRAL;
      },
    });
    const r = await avisarCambioDePrecio(port);
    expect(r.avisadas).toBe(3);
    expect(avisos).toHaveLength(3);
    expect(veces).toBe(1);
  });
});
