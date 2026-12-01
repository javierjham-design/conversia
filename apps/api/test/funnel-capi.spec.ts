import { describe, it, expect, beforeEach } from "vitest";
import { CAPI_FUNNEL_PROVIDER } from "@conversia/types";

/**
 * M1 — EL EMISOR DE LAS SEÑALES DEL EMBUDO: sella y encola.
 *
 * Las reglas puras (qué hito vale qué evento, el valor sin IVA, la deduplicación) viven en
 * `marketing-capi.spec.ts`. Acá se prueba el CABLEADO, que es donde los errores no se ven:
 *
 *  - **el sello** (`integration_events`), que es lo único que impide mandarle a Meta el mismo
 *    `Purchase` dos veces — y un valor contado doble le enseña que ese público paga el doble de
 *    lo que paga, así que la campaña sube la puja hasta dejar de ser rentable;
 *  - **la llave del sello**, que para un hito repetible lleva la referencia del hecho: sellada
 *    solo por nombre, la SEGUNDA recarga de un cliente nunca llegaría y el valor de por vida que
 *    ve la campaña quedaría congelado en su primera compra;
 *  - **el orden**: sellar ANTES de encolar, porque si el proceso muere entre medio preferimos
 *    perder una señal a duplicar un pago.
 *
 * La bandera se enciende en el cuerpo del archivo, antes de que corra la primera prueba:
 * `getEnv()` cachea en su PRIMERA llamada, y esa llamada ocurre dentro del emisor. Puesta
 * después, todas las pruebas pasarían por «apagado» sin probar nada.
 */
process.env.FUNNEL_CAPI_ENABLED = "true";

import { informarHitoCapiApi, informarHitoSinCuenta } from "../src/common/funnel-capi";

type Sello = { organizationId: string; provider: string; type: string; payload: unknown };
type Encolado = { nombre: string; datos: Record<string, any> };

function hacerDobles(opts: { brand?: string; sellosExistentes?: string[]; sellarFalla?: boolean } = {}) {
  const sellos: Sello[] = [];
  const encolados: Encolado[] = [];
  /** El orden real de los efectos, para poder exigir que el sello vaya primero. */
  const orden: string[] = [];
  const existentes = new Set(opts.sellosExistentes ?? []);
  const prisma = {
    admin: {
      organization: { findUnique: async () => ({ brand: opts.brand ?? "conversia" }) },
      integrationEvent: {
        findFirst: async ({ where }: any) => (existentes.has(where.type) ? { id: "sello" } : null),
        create: async ({ data }: any) => {
          if (opts.sellarFalla) throw new Error("se cayó la base");
          orden.push(`sello:${data.type}`);
          sellos.push(data);
          return data;
        },
      },
    },
  } as never;
  const queues = {
    capi: {
      add: async (nombre: string, datos: any) => {
        orden.push(`cola:${datos.source}`);
        encolados.push({ nombre, datos });
      },
    },
  } as never;
  return { prisma, queues, sellos, encolados, orden };
}

describe("un hito de UNA VEZ", () => {
  it("se sella con su nombre y se encola con el `source` del embudo", async () => {
    const d = hacerDobles();
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "registro", {
      extras: { eventId: "uuid-del-navegador", vertical: "barberia", clientIp: "200.1.2.3" },
    });

    expect(r).toEqual({ enviado: true, motivo: "ok" });
    expect(d.sellos).toHaveLength(1);
    expect(d.sellos[0]).toMatchObject({ organizationId: "org1", provider: CAPI_FUNNEL_PROVIDER, type: "registro" });
    expect(d.encolados).toHaveLength(1);
    expect(d.encolados[0]!.datos.source).toBe("funnel:registro");
  });

  it("sella ANTES de encolar", async () => {
    // Si el proceso muere entre medio, preferimos perder una señal a mandar un pago dos veces.
    const d = hacerDobles();
    await informarHitoCapiApi(d.prisma, d.queues, "org1", "registro");
    expect(d.orden).toEqual(["sello:registro", "cola:funnel:registro"]);
  });

  it("con el sello ya puesto no encola nada", async () => {
    const d = hacerDobles({ sellosExistentes: ["registro"] });
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "registro");
    expect(r.motivo).toBe("ya_enviado");
    expect(d.encolados).toHaveLength(0);
    expect(d.sellos).toHaveLength(0);
  });

  it("los extras del navegador y del request viajan al job", async () => {
    // Son los que hacen la deduplicación (`eventId`) y la calidad de coincidencia (`fbc`, IP,
    // user agent). Si se quedan acá, el evento llega pero Meta no lo puede unir a nadie.
    const d = hacerDobles();
    await informarHitoCapiApi(d.prisma, d.queues, "org1", "registro", {
      extras: { eventId: "uuid-1", fbc: "fb.1.1.abc", fbp: "fb.1.2.3", clientIp: "200.1.2.3", clientUserAgent: "Mozilla/5.0" },
    });
    expect(d.encolados[0]!.datos.extras).toMatchObject({
      eventId: "uuid-1",
      fbc: "fb.1.1.abc",
      fbp: "fb.1.2.3",
      clientIp: "200.1.2.3",
      clientUserAgent: "Mozilla/5.0",
    });
  });

  it("un hito sin valor no inventa un monto en el job", async () => {
    const d = hacerDobles();
    await informarHitoCapiApi(d.prisma, d.queues, "org1", "whatsapp_conectado");
    expect(d.encolados[0]!.datos.value).toBeNull();
    expect(d.encolados[0]!.datos.currency).toBeNull();
  });
});

describe("la RECARGA, que se repite", () => {
  it("se sella con la referencia del pago, no con el nombre del hito", async () => {
    const d = hacerDobles();
    await informarHitoCapiApi(d.prisma, d.queues, "org1", "recarga", {
      valorClp: 24_990,
      extras: { referencia: "rec-1", tipo: "recarga" },
    });
    expect(d.sellos[0]!.type).toBe("recarga:rec-1");
  });

  it("la SEGUNDA recarga del mismo cliente sí se manda", async () => {
    // Es el defecto que la llave evita: sellada por nombre, el valor de por vida que ve la
    // campaña quedaría congelado en la primera compra de cada cliente.
    const d = hacerDobles({ sellosExistentes: ["recarga:rec-1"] });
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "recarga", {
      valorClp: 24_990,
      extras: { referencia: "rec-2", tipo: "recarga" },
    });
    expect(r).toEqual({ enviado: true, motivo: "ok" });
    expect(d.sellos[0]!.type).toBe("recarga:rec-2");
  });

  it("pero el MISMO pago dos veces, no", async () => {
    const d = hacerDobles({ sellosExistentes: ["recarga:rec-1"] });
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "recarga", {
      valorClp: 24_990,
      extras: { referencia: "rec-1", tipo: "recarga" },
    });
    expect(r.motivo).toBe("ya_enviado");
    expect(d.encolados).toHaveLength(0);
  });

  it("sin referencia no se manda: no habría con qué deduplicarla", async () => {
    const d = hacerDobles();
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "recarga", { valorClp: 24_990 });
    expect(r.motivo).toBe("sin_referencia");
    expect(d.encolados).toHaveLength(0);
  });

  it("y el monto viaja en el job, que es con lo que Meta optimiza por ingreso", async () => {
    const d = hacerDobles();
    await informarHitoCapiApi(d.prisma, d.queues, "org1", "recarga", {
      valorClp: 24_990,
      extras: { referencia: "rec-9" },
    });
    expect(d.encolados[0]!.datos.value).toBe(24_990);
    expect(d.encolados[0]!.datos.currency).toBe("CLP");
  });
});

describe("TuBot no entra", () => {
  it("ni sella ni encola: sus datos no entrenan la campaña de Conversia", async () => {
    const d = hacerDobles({ brand: "tubot" });
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "registro");
    expect(r.motivo).toBe("otra_marca");
    expect(d.sellos).toHaveLength(0);
    expect(d.encolados).toHaveLength(0);
  });
});

describe("una señal de marketing no puede tumbar un registro ni un cobro", () => {
  it("si la base falla al sellar, devuelve el error y no lanza", async () => {
    const d = hacerDobles({ sellarFalla: true });
    const r = await informarHitoCapiApi(d.prisma, d.queues, "org1", "registro");
    expect(r).toEqual({ enviado: false, motivo: "error" });
    expect(d.encolados).toHaveLength(0);
  });
});

describe("los hitos SIN cuenta (el borrador de /crear y la compra sin registro)", () => {
  it("se encolan con la organización vacía y la referencia en los extras", async () => {
    // El transporte los reconoce por el hito y no va a buscar un dueño que no existe.
    const d = hacerDobles();
    const r = await informarHitoSinCuenta(d.queues, "lead", {
      referencia: "draft-1",
      extras: { eventId: "uuid-lead", vertical: "barberia" },
    });
    expect(r).toEqual({ enviado: true, motivo: "ok" });
    expect(d.encolados[0]!.datos.organizationId).toBe("");
    expect(d.encolados[0]!.datos.source).toBe("funnel:lead");
    expect(d.encolados[0]!.datos.extras.referencia).toBe("draft-1");
  });

  it("no sellan nada: el sello es por organización y todavía no hay ninguna", async () => {
    const d = hacerDobles();
    await informarHitoSinCuenta(d.queues, "lead", { referencia: "draft-1" });
    expect(d.sellos).toHaveLength(0);
  });

  it("la referencia no se puede sobrescribir desde los extras", async () => {
    // Si un extra la pisara, dos borradores podrían salir con el mismo `event_id` y Meta uniría
    // los leads de distintas personas en uno.
    const d = hacerDobles();
    await informarHitoSinCuenta(d.queues, "lead", { referencia: "draft-1", extras: { referencia: "otra" } });
    expect(d.encolados[0]!.datos.extras.referencia).toBe("draft-1");
  });

  it("sin referencia no se encola", async () => {
    const d = hacerDobles();
    const r = await informarHitoSinCuenta(d.queues, "lead", { referencia: "" });
    expect(r.motivo).toBe("sin_referencia");
    expect(d.encolados).toHaveLength(0);
  });
});

describe("el proveedor del sello", () => {
  it("tiene un nombre propio y no se mezcla con los eventos de funnel del tenant", async () => {
    expect(CAPI_FUNNEL_PROVIDER).toBe("capi_funnel");
    expect(CAPI_FUNNEL_PROVIDER).not.toBe("funnel");
  });
});
