import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * L2 (19-dic-2026) — LA CONVERSIÓN QUE NO SE PUEDE MANDAR ESPERA EN LA COLA, NO SE PIERDE.
 *
 * Prueba de COMPORTAMIENTO (no de texto): una base y un Meta falsos. Sin credenciales de la marca el
 * Purchase de un pago queda `pending` y no llama a Meta; el mismo pago no se encola dos veces; con Meta
 * caído también espera; los interruptores siguen siendo cortes; y la cola sale cuando se cargan las
 * credenciales, o vence a los 7 días.
 */

const estado = vi.hoisted(() => ({
  ajustes: [] as Array<{ key: string; value: string }>,
  cola: new Map<string, { id: string; eventKey: string; brand: string; job: unknown; status: string; attempts: number; lastError: string | null; createdAt: Date; sentAt: Date | null }>(),
  envioHabilitado: true,
  respuestaDeMeta: { status: 200, body: { events_received: 2 } } as { status: number; body: unknown } | "red",
  llamadasAMeta: [] as Array<{ url: string; body: any }>,
}));

vi.mock("@conversia/config", () => ({
  getEnv: () => ({ FUNNEL_CAPI_ENABLED: estado.envioHabilitado, META_GRAPH_VERSION: "v21.0" }),
  fetchGraphWithProof: async (url: string, _token: string, init: { body: string }) => {
    estado.llamadasAMeta.push({ url, body: JSON.parse(init.body) });
    if (estado.respuestaDeMeta === "red") throw new Error("ECONNRESET");
    const r = estado.respuestaDeMeta;
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  },
}));

vi.mock("./credentials", () => ({ decryptCredential: (c: string) => c.replace(/^cifrado:/, "") }));

vi.mock("@conversia/database", () => {
  let n = 0;
  const admin = {
    platformSetting: {
      findMany: async ({ where }: any) => estado.ajustes.filter((a) => where.key.in.includes(a.key)),
      upsert: async () => ({}),
    },
    organization: { findUnique: async () => null },
    organizationUser: { findFirst: async () => null },
    user: { findUnique: async () => null },
    capiOutbox: {
      upsert: async ({ where, create, update }: any) => {
        const ya = estado.cola.get(where.eventKey);
        if (ya) {
          ya.attempts += update.attempts.increment;
          ya.lastError = update.lastError;
          return ya;
        }
        const fila = { id: `c${++n}`, ...create, createdAt: new Date(), sentAt: null };
        estado.cola.set(where.eventKey, fila);
        return fila;
      },
      updateMany: async ({ where, data }: any) => {
        // Filtros que usa la cola: por estado, por id, y «antes de» sobre createdAt o claimedAt.
        const cumple = (f: any) =>
          (where.id === undefined || f.id === where.id) &&
          (where.status === undefined || f.status === where.status) &&
          (where.createdAt?.lt === undefined || f.createdAt < where.createdAt.lt) &&
          (where.claimedAt?.lt === undefined || (f.claimedAt != null && f.claimedAt < where.claimedAt.lt));
        let count = 0;
        for (const f of estado.cola.values()) {
          if (cumple(f)) {
            const { attempts, ...resto } = data;
            Object.assign(f, resto);
            if (attempts?.increment) f.attempts += attempts.increment;
            count++;
          }
        }
        return { count };
      },
      findMany: async ({ where }: any) => [...estado.cola.values()].filter((f) => f.status === where.status),
      update: async ({ where, data }: any) => {
        const f = [...estado.cola.values()].find((x) => x.id === where.id)!;
        Object.assign(f, data);
        return f;
      },
    },
  };
  return { getAdminPrisma: () => admin };
});

import { processFunnelCapiJob, reintentarCapiPendientes } from "./capi-funnel";

/** Un pago de `/precios` sin cuenta: Subscribe + Purchase, con su `commerceOrder` de referencia. */
const pago = (orden: string) => ({
  organizationId: "",
  source: "funnel:compra_sin_cuenta",
  occurredAt: new Date().toISOString(),
  value: 24_990,
  extras: { referencia: orden, email: "cliente@gmail.com", phone: "+56911112222", fbc: "fb.1.1.abc", fbp: "fb.1.2.def" },
});

const credenciales = (clave = "marketing:meta:conversia", enabled = true) =>
  estado.ajustes.push({ key: clave, value: JSON.stringify({ datasetId: "DS1", tokenCipher: "cifrado:TOKEN", enabled, pixelId: "PX" }) });

beforeEach(() => {
  estado.ajustes = [];
  estado.cola.clear();
  estado.envioHabilitado = true;
  estado.respuestaDeMeta = { status: 200, body: { events_received: 2 } };
  estado.llamadasAMeta = [];
});

describe("L2 — sin credenciales de la marca, el pago espera en la cola", () => {
  it("queda pending con la llave del pago y NO se llama a Meta", async () => {
    expect(await processFunnelCapiJob(pago("ORD-1") as never)).toBe("pendiente");
    expect(estado.llamadasAMeta).toHaveLength(0);
    const fila = estado.cola.get("compra_sin_cuenta:ORD-1");
    expect(fila).toMatchObject({ status: "pending", brand: "conversia", attempts: 1, lastError: "sin_credenciales" });
  });

  it("el mismo pago dos veces es UNA fila (suma el intento)", async () => {
    await processFunnelCapiJob(pago("ORD-1") as never);
    await processFunnelCapiJob(pago("ORD-1") as never);
    expect(estado.cola.size).toBe(1);
    expect(estado.cola.get("compra_sin_cuenta:ORD-1")?.attempts).toBe(2);
  });

  it("aunque el interruptor de entorno esté apagado: sin credenciales no hay nada que cortar, espera", async () => {
    estado.envioHabilitado = false;
    expect(await processFunnelCapiJob(pago("ORD-2") as never)).toBe("pendiente");
  });
});

describe("L2 — con credenciales de la marca, sale", () => {
  it("manda Subscribe + Purchase al conjunto de datos de la marca, con el valor en CLP sin IVA", async () => {
    credenciales();
    expect(await processFunnelCapiJob(pago("ORD-3") as never)).toBe("enviado");
    expect(estado.llamadasAMeta).toHaveLength(1);
    expect(estado.llamadasAMeta[0].url).toContain("/DS1/events");
    const eventos = estado.llamadasAMeta[0].body.data;
    expect(eventos.map((e: any) => e.event_name)).toEqual(["Subscribe", "Purchase"]);
    const purchase = eventos.find((e: any) => e.event_name === "Purchase");
    // Sin IVA (decisión de M1): 24.990 / 1,19 = 21.000. Meta optimiza por lo que el cliente deja.
    expect(purchase.custom_data).toMatchObject({ value: 21_000, currency: "CLP" });
    expect(purchase.event_id).toContain("ORD-3"); // el id del pago: Meta deduplica por ahí
    expect(estado.cola.size).toBe(0);
  });

  it("la clave sin marca (la de antes de L2) sirve de respaldo", async () => {
    credenciales("marketing:meta");
    expect(await processFunnelCapiJob(pago("ORD-4") as never)).toBe("enviado");
  });

  it("Meta caído (503) o sin red: espera en la cola", async () => {
    credenciales();
    estado.respuestaDeMeta = { status: 503, body: {} };
    expect(await processFunnelCapiJob(pago("ORD-5") as never)).toBe("pendiente");
    expect(estado.cola.get("compra_sin_cuenta:ORD-5")?.lastError).toBe("meta_503");
    estado.respuestaDeMeta = "red";
    expect(await processFunnelCapiJob(pago("ORD-6") as never)).toBe("pendiente");
  });

  it("un rechazo de Meta (400) no se reintenta: daría lo mismo", async () => {
    credenciales();
    estado.respuestaDeMeta = { status: 400, body: { error: { message: "Invalid parameter" } } };
    expect(await processFunnelCapiJob(pago("ORD-7") as never)).toBe("descartado");
    expect(estado.cola.size).toBe(0);
  });

  it("con credenciales y el interruptor del panel apagado: es un corte, ni se manda ni se encola", async () => {
    credenciales("marketing:meta:conversia", false);
    expect(await processFunnelCapiJob(pago("ORD-8") as never)).toBe("descartado");
    expect(estado.llamadasAMeta).toHaveLength(0);
    expect(estado.cola.size).toBe(0);
  });

  it("con credenciales y el entorno apagado: corte, tampoco se encola", async () => {
    credenciales();
    estado.envioHabilitado = false;
    expect(await processFunnelCapiJob(pago("ORD-9") as never)).toBe("descartado");
    expect(estado.cola.size).toBe(0);
  });
});

describe("L2 — la cola se vacía cuando se puede", () => {
  it("al cargar las credenciales, lo pendiente sale (una vez) y queda `sent`", async () => {
    for (const o of ["A", "B", "C"]) await processFunnelCapiJob(pago(o) as never);
    credenciales();
    const r = await reintentarCapiPendientes();
    expect(r).toMatchObject({ enviados: 3, siguenPendientes: 0 });
    expect([...estado.cola.values()].every((f) => f.status === "sent" && f.sentAt)).toBe(true);
    expect(estado.llamadasAMeta).toHaveLength(3);
    // Una segunda pasada no vuelve a mandar nada.
    await reintentarCapiPendientes();
    expect(estado.llamadasAMeta).toHaveLength(3);
  });

  it("sin credenciales todavía, siguen pendientes", async () => {
    await processFunnelCapiJob(pago("D") as never);
    expect(await reintentarCapiPendientes()).toMatchObject({ enviados: 0, siguenPendientes: 1 });
  });

  it("lo que lleva más de 7 días en la cola vence: Meta ya no lo aceptaría", async () => {
    await processFunnelCapiJob(pago("VIEJO") as never);
    estado.cola.get("compra_sin_cuenta:VIEJO")!.createdAt = new Date(Date.now() - 8 * 24 * 3600_000);
    credenciales();
    const r = await reintentarCapiPendientes();
    expect(r).toMatchObject({ vencidos: 1, enviados: 0 });
    expect(estado.cola.get("compra_sin_cuenta:VIEJO")?.status).toBe("expired");
    expect(estado.llamadasAMeta).toHaveLength(0);
  });

  it("dos pasadas A LA VEZ (dos réplicas del worker) no mandan la misma fila dos veces", async () => {
    for (const o of ["P1", "P2", "P3", "P4", "P5"]) await processFunnelCapiJob(pago(o) as never);
    credenciales();
    const [a, b] = await Promise.all([reintentarCapiPendientes(), reintentarCapiPendientes()]);
    expect(a.enviados + b.enviados).toBe(5);
    // Cada pago manda Subscribe + Purchase en UNA llamada: cinco llamadas, no diez.
    expect(estado.llamadasAMeta).toHaveLength(5);
    expect([...estado.cola.values()].every((f) => f.status === "sent")).toBe(true);
  });

  it("una fila tomada por una pasada que se cayó vuelve a la cola a los 10 min (y no antes)", async () => {
    await processFunnelCapiJob(pago("CAIDA") as never);
    const fila = estado.cola.get("compra_sin_cuenta:CAIDA")! as any;
    Object.assign(fila, { status: "sending", claimedAt: new Date(Date.now() - 5 * 60_000) });
    credenciales();
    expect(await reintentarCapiPendientes()).toMatchObject({ enviados: 0 });
    expect(fila.status).toBe("sending");
    fila.claimedAt = new Date(Date.now() - 11 * 60_000);
    expect(await reintentarCapiPendientes()).toMatchObject({ enviados: 1 });
    expect(fila.status).toBe("sent");
  });
});
