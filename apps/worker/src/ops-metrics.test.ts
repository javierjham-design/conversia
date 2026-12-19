import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { api5xxRedisKey, jobsFailedRedisKey } from "@conversia/types";
import { combinarFilas, contarJobFallido, esFalloDefinitivo, horasAConsolidar, inicioDeHora, leerContadores, runOpsMetrics, type ConteoDeOrg } from "./ops-metrics";

/**
 * VIGILANTE V1 (ADR-26) — la consolidación de métricas por hora.
 *
 * Lo que la pantalla y el resumen diario van a creer viene de acá: una hora mal cortada, un tenant
 * contado dos veces o un fallo que se reintentó contado como caída serían números falsos que
 * nadie revisa. La prueba de carga (`tools/sim/vigilante.mjs v1`) contrasta la tabla con la base
 * real; esto fija las reglas.
 */
const H = (iso: string) => new Date(iso);
const conteo = (organizationId: string, c: Partial<ConteoDeOrg> = {}): ConteoDeOrg => ({ organizationId, inbound: 0, botReplied: 0, humanReplied: 0, sendFailed: 0, ...c });

describe("qué horas se consolidan", () => {
  it("la hora en curso, PARCIAL, y la anterior completa: lo que entró justo antes del cambio de hora no se pierde", () => {
    const [anterior, actual] = horasAConsolidar(H("2026-12-18T14:17:42.123Z"));
    expect(actual.toISOString()).toBe("2026-12-18T14:00:00.000Z");
    expect(anterior.toISOString()).toBe("2026-12-18T13:00:00.000Z");
  });

  it("en el cambio de día la anterior es la última hora del día anterior", () => {
    expect(horasAConsolidar(H("2026-12-19T00:02:00Z")).map((h) => h.toISOString())).toEqual(["2026-12-18T23:00:00.000Z", "2026-12-19T00:00:00.000Z"]);
  });

  it("el inicio de hora es UTC, el mismo corte que usan los contadores de Redis", () => {
    const h = inicioDeHora(H("2026-12-18T14:59:59.999Z"));
    expect(h.toISOString()).toBe("2026-12-18T14:00:00.000Z");
    expect(api5xxRedisKey(h)).toBe("conversia:api:5xx:2026-12-18T14");
    expect(jobsFailedRedisKey(H("2026-12-18T14:59:59Z"))).toBe("conversia:jobs:failed:2026-12-18T14");
  });
});

describe("combinarFilas", () => {
  const sinContadores = { api5xx: 0, jobsFailed: 0 };

  it("un tenant SIN tráfico no tiene fila (ni siquiera si aparece con costo cero)", () => {
    const r = combinarFilas([conteo("org_a", { inbound: 3, botReplied: 3 })], new Map(), new Map([["org_quieta", 0]]), sinContadores);
    expect(r.orgs.map((f) => f.organizationId)).toEqual(["org_a"]);
  });

  it("una org cuyos únicos mensajes de la hora fueron notas internas o de sistema (todo en cero) no tiene fila", () => {
    // La consulta agrupa TODOS los mensajes de la hora: una org con solo notas internas vuelve
    // con sus cuatro conteos en cero. Sin el filtro, sería la fila de ceros que no queremos.
    const r = combinarFilas([conteo("org_notas"), conteo("org_a", { inbound: 1 })], new Map(), new Map(), sinContadores);
    expect(r.orgs.map((f) => f.organizationId)).toEqual(["org_a"]);
  });

  it("un tenant que solo gastó IA (sin mensajes en la hora) SÍ tiene fila", () => {
    const r = combinarFilas([], new Map(), new Map([["org_ia", 0.0123]]), sinContadores);
    expect(r.orgs).toEqual([{ organizationId: "org_ia", inbound: 0, botReplied: 0, humanReplied: 0, sendFailed: 0, p50ReplyMs: null, aiCostUsd: 0.0123 }]);
  });

  it("la fila de plataforma va SIEMPRE, aunque la hora esté quieta", () => {
    const r = combinarFilas([], new Map(), new Map(), sinContadores);
    expect(r.orgs).toEqual([]);
    expect(r.plataforma).toEqual({ inbound: 0, botReplied: 0, humanReplied: 0, sendFailed: 0, aiCostUsd: 0, p50ReplyMs: null, api5xx: 0, jobsFailed: 0 });
  });

  it("la plataforma suma las orgs y trae los contadores que no son de nadie", () => {
    const r = combinarFilas(
      [conteo("a", { inbound: 10, botReplied: 8, humanReplied: 1, sendFailed: 1 }), conteo("b", { inbound: 5, botReplied: 5 })],
      new Map<string | null, number>([["a", 1500.4], ["b", 900.6], [null, 1200.2]]),
      new Map([["a", 0.25], ["b", 0.125]]),
      { api5xx: 7, jobsFailed: 2 },
    );
    expect(r.plataforma).toEqual({ inbound: 15, botReplied: 13, humanReplied: 1, sendFailed: 1, aiCostUsd: 0.375, p50ReplyMs: 1200, api5xx: 7, jobsFailed: 2 });
    expect(r.orgs.find((f) => f.organizationId === "a")).toMatchObject({ p50ReplyMs: 1500, aiCostUsd: 0.25 });
    expect(r.orgs.find((f) => f.organizationId === "b")).toMatchObject({ p50ReplyMs: 901 });
  });

  it("la mediana de la plataforma es la de la base, NO un promedio de medianas", () => {
    // a: una espera de 100 s; b: nueve de 1 s. Promediar medianas daría ~50 s; la real es 1 s.
    const r = combinarFilas([conteo("a", { inbound: 1 }), conteo("b", { inbound: 9 })], new Map<string | null, number>([["a", 100_000], ["b", 1000], [null, 1000]]), new Map(), sinContadores);
    expect(r.plataforma.p50ReplyMs).toBe(1000);
  });

  it("una mediana de una org que no tuvo conteos no inventa una fila", () => {
    const r = combinarFilas([], new Map<string | null, number>([["fantasma", 500]]), new Map(), sinContadores);
    expect(r.orgs).toEqual([]);
  });
});

describe("jobs fallidos: solo el fallo DEFINITIVO", () => {
  it("un intento que BullMQ va a reintentar no cuenta", () => {
    expect(esFalloDefinitivo({ attemptsMade: 1, opts: { attempts: 3 } })).toBe(false);
    expect(esFalloDefinitivo({ attemptsMade: 2, opts: { attempts: 3 } })).toBe(false);
  });
  it("el que agota los intentos cuenta", () => {
    expect(esFalloDefinitivo({ attemptsMade: 3, opts: { attempts: 3 } })).toBe(true);
    expect(esFalloDefinitivo({ attemptsMade: 1, opts: {} })).toBe(true); // sin `attempts`: uno solo
  });
  it("uno que BullMQ terminó antes (UnrecoverableError) cuenta aunque le queden intentos", () => {
    expect(esFalloDefinitivo({ attemptsMade: 1, finishedOn: Date.now(), opts: { attempts: 3 } })).toBe(true);
  });
  it("sin job (BullMQ a veces no lo trae) cuenta: no hay reintento posible", () => {
    expect(esFalloDefinitivo(undefined)).toBe(true);
  });

  it("suma en el hash de la hora, por cola, con vencimiento", async () => {
    const redis = { hincrby: vi.fn(async () => 1), expire: vi.fn(async () => 1) };
    const ahora = H("2026-12-18T09:30:00Z");
    expect(await contarJobFallido(redis, "outbound-messages", { attemptsMade: 3, opts: { attempts: 3 } }, ahora)).toBe(true);
    expect(redis.hincrby).toHaveBeenCalledWith("conversia:jobs:failed:2026-12-18T09", "outbound-messages", 1);
    expect(redis.expire).toHaveBeenCalledWith("conversia:jobs:failed:2026-12-18T09", 3 * 86_400);
    expect(await contarJobFallido(redis, "outbound-messages", { attemptsMade: 1, opts: { attempts: 3 } }, ahora)).toBe(false);
    expect(redis.hincrby).toHaveBeenCalledTimes(1);
  });

  it("si Redis falla no tumba el manejador de fallos del worker", async () => {
    const redis = { hincrby: vi.fn(async () => { throw new Error("redis caído"); }), expire: vi.fn() };
    await expect(contarJobFallido(redis as never, "x", undefined)).resolves.toBe(false);
  });
});

describe("contadores de Redis de una hora", () => {
  it("suma los jobs de todas las colas y lee los 5xx", async () => {
    const redis = { get: vi.fn(async () => "4"), hvals: vi.fn(async () => ["2", "3", "basura"]) };
    expect(await leerContadores(redis, H("2026-12-18T09:00:00Z"))).toEqual({ api5xx: 4, jobsFailed: 5 });
    expect(redis.get).toHaveBeenCalledWith("conversia:api:5xx:2026-12-18T09");
  });
  it("sin Redis, ceros (la fila de la hora se guarda igual)", async () => {
    const redis = { get: vi.fn(async () => { throw new Error("x"); }), hvals: vi.fn(async () => { throw new Error("x"); }) };
    expect(await leerContadores(redis, H("2026-12-18T09:00:00Z"))).toEqual({ api5xx: 0, jobsFailed: 0 });
  });
});

describe("una sola consolidación a la vez", () => {
  it("si otra réplica tiene el cerrojo, esta pasada no lee ni escribe nada", async () => {
    const redis = { set: vi.fn(async () => null), del: vi.fn(), get: vi.fn(), hvals: vi.fn() };
    expect(await runOpsMetrics(redis as never)).toBeNull();
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });
});

describe("el worker la arranca y cuenta los fallos", () => {
  const main = readFileSync(join(__dirname, "main.ts"), "utf8").replace(/\r\n/g, "\n");
  it("arranca la consolidación y la apaga en el cierre", () => {
    expect(main).toMatch(/const stopOpsMetrics = startOpsMetrics\(connection\);/);
    expect(main).toMatch(/\n\s+stopOpsMetrics\(\);/);
  });
  it("cuenta el fallo dentro del manejador `failed` de TODOS los workers", () => {
    const bucle = main.slice(main.indexOf("for (const w of allWorkers)"));
    expect(bucle.slice(0, 400)).toContain("contarJobFallido(connection, w.name, job)");
  });
});
