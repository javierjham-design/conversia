import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RailwayCliente } from "@conversia/database";
import { SIN_LATIDO_MS, edadDelLatido, reglaWorkerSinLatido } from "../src/platform/autocorreccion-latido";
import { estadoDeAutocorreccion, type AccionDeAutocorreccion } from "../src/platform/vigilante-resumen";

/**
 * VIGILANTE V4 (ADR-26) — lo que la API pone en la autocorrección: la regla «worker sin latido» (un
 * worker caído no puede reiniciarse a sí mismo) y el estado en la pantalla.
 */
const T0 = Date.parse("2026-12-19T15:00:00Z");
const latido = (haceMs: number) => JSON.stringify({ ts: Date.now() - haceMs, pid: 7 });

describe("latido del worker", () => {
  it("edad: sin latido = infinito; latido ilegible = infinito", () => {
    expect(edadDelLatido(null, T0)).toBe(Infinity);
    expect(edadDelLatido("basura", T0)).toBe(Infinity);
    expect(edadDelLatido(JSON.stringify({ ts: T0 - 5000 }), T0)).toBe(5000);
  });

  it("detecta solo pasados 2 min sin latir (el latido se escribe cada 15 s)", async () => {
    const regla = (raw: string | null) => reglaWorkerSinLatido({ get: async () => raw } as never, { railwayToken: "", railwayApi: "x", servicio: "worker" }, null);
    expect(await regla(latido(60_000)).detectar()).toEqual([]);
    expect((await regla(latido(SIN_LATIDO_MS + 5_000)).detectar())[0]).toMatchObject({ target: "servicio/worker" });
    expect((await regla(null).detectar())[0].reason).toBe("el worker no tiene latido");
  });

  it("tope: 1 cada 30 min; verifica a los 5 min; sin token no puede actuar", () => {
    const r = reglaWorkerSinLatido({ get: async () => null } as never, { railwayToken: "", railwayApi: "x", servicio: "worker" }, null);
    expect(r.tope).toEqual({ max: 1, ventanaMs: 30 * 60_000, porTarget: true });
    expect(r.verificarTrasMs).toBe(5 * 60_000);
    expect(r.puedeActuar!()).toBe(false);
  });

  it("actuar: reinicia el despliegue VIVO (SUCCESS) del servicio worker en Railway", async () => {
    const railway = {
      contexto: vi.fn(async () => ({ projectId: "p1", environmentId: "e1" })),
      servicios: vi.fn(async () => [{ id: "s-api", name: "api" }, { id: "s-worker", name: "worker" }]),
      despliegues: vi.fn(async () => [{ id: "d-new", status: "CRASHED", createdAt: "x", commitHash: "a" }, { id: "d-ok", status: "SUCCESS", createdAt: "x", commitHash: "a" }]),
      reiniciar: vi.fn(async () => undefined),
    };
    const r = reglaWorkerSinLatido({ get: async () => null } as never, { railwayToken: "t", railwayApi: "x", servicio: "worker" }, railway as unknown as RailwayCliente);
    expect(await r.actuar({ target: "servicio/worker", reason: "x" })).toEqual({ ok: true, detalle: "reiniciado el despliegue d-ok" });
    expect(railway.despliegues).toHaveBeenCalledWith({ projectId: "p1", serviceId: "s-worker", environmentId: "e1" });
    expect(railway.reiniciar).toHaveBeenCalledWith("d-ok");
  });

  it("resuelto = volvió a latir (menos de 1 min)", async () => {
    expect(await reglaWorkerSinLatido({ get: async () => latido(10_000) } as never, { railwayToken: "", railwayApi: "x", servicio: "worker" }, null).resuelto!("servicio/worker")).toBe(true);
    expect(await reglaWorkerSinLatido({ get: async () => null } as never, { railwayToken: "", railwayApi: "x", servicio: "worker" }, null).resuelto!("servicio/worker")).toBe(false);
  });

  it("la API la corre cada 30 s (servicio registrado) y tiene su canal de alerta", () => {
    const mod = readFileSync(join(__dirname, "..", "src", "app.module.ts"), "utf8");
    expect(mod).toContain("AutocorreccionLatidoService");
    const svc = readFileSync(join(__dirname, "..", "src", "platform", "autocorreccion-latido.service.ts"), "utf8");
    expect(svc).toContain("setInterval(correr, 30_000)");
    const regla = readFileSync(join(__dirname, "..", "src", "platform", "autocorreccion-latido.ts"), "utf8");
    expect(regla).toContain("opsAlertApi(");
  });
});

describe("estado de la autocorrección en la pantalla", () => {
  const accion = (over: Partial<AccionDeAutocorreccion> = {}): AccionDeAutocorreccion => ({ id: `a${Math.random()}`, rule: "job_transitorio", target: "inbound-messages/1", reason: "503", result: "hecho", dryRun: false, detail: null, startedAt: new Date(T0 - 60_000), resolved: true, escalatedAt: null, ...over });
  const worker = { ts: T0 - 30_000, autofix: false, railway: true };
  const latidoApi = { ts: T0 - 20_000, autofix: false };

  it("en seco y sano: verde, y dice que no hace nada", () => {
    const e = estadoDeAutocorreccion(worker, latidoApi, [accion({ result: "en_seco", dryRun: true })], T0);
    expect(e).toMatchObject({ semaforo: "verde", modo: "en_seco" });
    expect(e.texto).toContain("En seco");
    expect(e.resumen.enSeco).toBe(1);
  });
  it("sin RAILWAY_TOKEN: amarillo y lo dice", () => {
    expect(estadoDeAutocorreccion({ ...worker, railway: false }, latidoApi, [], T0)).toMatchObject({ semaforo: "amarillo", texto: expect.stringContaining("sin RAILWAY_TOKEN") });
  });
  it("algo escalado o fallido en 24 h: rojo", () => {
    expect(estadoDeAutocorreccion({ ...worker, autofix: true }, latidoApi, [accion({ escalatedAt: new Date(T0 - 1000), resolved: false })], T0).semaforo).toBe("rojo");
    expect(estadoDeAutocorreccion({ ...worker, autofix: true }, latidoApi, [accion({ result: "fallo" })], T0).semaforo).toBe("rojo");
  });
  it("la regla del latido (API) no corre: amarillo", () => {
    expect(estadoDeAutocorreccion(worker, null, [], T0).texto).toContain("la regla del latido (API) no corre");
  });
  it("el worker no corre la autocorrección hace > 5 min: rojo", () => {
    expect(estadoDeAutocorreccion({ ...worker, ts: T0 - 10 * 60_000 }, latidoApi, [], T0).semaforo).toBe("rojo");
  });
  it("las últimas 50 acciones con el nombre de la regla en español", () => {
    const e = estadoDeAutocorreccion(worker, latidoApi, Array.from({ length: 70 }, () => accion()), T0);
    expect(e.ultimas).toHaveLength(50);
    expect(e.ultimas[0].nombre).toBe("Job con error transitorio");
  });
});
