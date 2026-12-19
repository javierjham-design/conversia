import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BadGatewayException, NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { api5xxRedisKey } from "@conversia/types";
import { AllExceptionsFilter, cuentaComo5xx } from "../src/common/all-exceptions.filter";
import { CACHE_KEY, FRESCO_MS, consultarGithub, estadoDeGithub, type EstadoGithub } from "../src/platform/vigilante-github";
import {
  WORKFLOWS_VIGILADOS,
  chequeosParaPantalla,
  estadoDeConsolidacion,
  estadoDeWorkflow,
  estadoDelCanario,
  peorSemaforo,
  resumirMetricas,
  type FilaDeMetrica,
} from "../src/platform/vigilante-resumen";

/**
 * VIGILANTE V1 (ADR-26) — lo que la pantalla `/admin/vigilante` le dice al dueño.
 *
 * Una pantalla de vigilancia que miente en verde es peor que no tenerla: se la mira, se confía y
 * no se busca más. Estas pruebas fijan cuándo algo sale en rojo, en amarillo o en gris.
 */
const AHORA = Date.parse("2026-12-18T14:20:00Z");

// ───────────────────────── contador de 5xx ─────────────────────────

function host(path: string) {
  const res = { setHeader: vi.fn(), status: vi.fn(() => res), json: vi.fn(() => res) };
  const req = { headers: {}, originalUrl: path, url: path, method: "GET" };
  return { res, h: { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) } as never };
}

describe("los 5xx de la API se cuentan por hora", () => {
  it("cuenta 500 y 503, no los 4xx ni el /health que responde 503 a propósito", () => {
    expect(cuentaComo5xx(500, "/conversations")).toBe(true);
    expect(cuentaComo5xx(503, "/billing/me")).toBe(true);
    expect(cuentaComo5xx(499, "/x")).toBe(false);
    expect(cuentaComo5xx(404, "/x")).toBe(false);
    expect(cuentaComo5xx(503, "/health/status")).toBe(false);
    expect(cuentaComo5xx(503, "/health/fuse")).toBe(false);
  });

  it("un error no controlado suma 1 en la clave de la hora y la respuesta sale igual (500 opaco)", async () => {
    const contador = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1) };
    const { res, h } = host("/conversations/abc?x=1");
    new AllExceptionsFilter(contador).catch(new Error("se cayó la base"), h);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(contador.incr).toHaveBeenCalledWith(api5xxRedisKey(new Date()));
    await vi.waitFor(() => expect(contador.expire).toHaveBeenCalledWith(api5xxRedisKey(new Date()), 3 * 86_400));
  });

  it("una HttpException 5xx también cuenta; una 404 no; el 503 de /health/status no", () => {
    const contador = { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1) };
    new AllExceptionsFilter(contador).catch(new BadGatewayException("Meta no respondió"), host("/channels").h);
    new AllExceptionsFilter(contador).catch(new NotFoundException("No existe"), host("/channels").h);
    new AllExceptionsFilter(contador).catch(new ServiceUnavailableException({ ok: false }), host("/health/status").h);
    expect(contador.incr).toHaveBeenCalledTimes(1);
  });

  it("si Redis falla, el cliente recibe su respuesta igual", async () => {
    const contador = { incr: vi.fn(async () => { throw new Error("redis caído"); }), expire: vi.fn() };
    const { res, h } = host("/x");
    expect(() => new AllExceptionsFilter(contador).catch(new Error("boom"), h)).not.toThrow();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 500, message: "Error interno del servidor" }));
  });

  it("sin contador (como lo construían antes) no cambia nada", () => {
    const { res, h } = host("/x");
    new AllExceptionsFilter().catch(new Error("boom"), h);
    expect(res.status).toHaveBeenCalledWith(500);
  });

  it("main.ts le pasa el Redis de las colas al filtro", () => {
    const main = readFileSync(join(__dirname, "..", "src", "main.ts"), "utf8");
    expect(main).toContain("new AllExceptionsFilter(app.get(QueueService).connection)");
  });
});

// ───────────────────────── salud ─────────────────────────

describe("salud: los mismos chequeos que /health/status", () => {
  it("cada chequeo con nombre en español y su detalle; uno nuevo sale con su clave", () => {
    const r = chequeosParaPantalla({ database: { ok: true }, worker: { ok: false, detail: "sin latido" }, nuevo: { ok: true, detail: 3 } });
    expect(r).toEqual([
      { clave: "database", nombre: "Base de datos", semaforo: "verde", detalle: null },
      { clave: "worker", nombre: "Worker (latido)", semaforo: "rojo", detalle: "sin latido" },
      { clave: "nuevo", nombre: "nuevo", semaforo: "verde", detalle: "3" },
    ]);
  });

  it("el controlador usa `reunirChequeos`, la misma función que /health/status", () => {
    const vig = readFileSync(join(__dirname, "..", "src", "platform", "vigilante.controller.ts"), "utf8");
    const health = readFileSync(join(__dirname, "..", "src", "health.controller.ts"), "utf8");
    expect(vig).toContain("reunirChequeos(this.queues, this.prisma)");
    expect(health).toContain("const checks = await reunirChequeos(this.queues, this.prisma);");
  });
});

// ───────────────────────── workflows ─────────────────────────

describe("workflows de GitHub", () => {
  const w = WORKFLOWS_VIGILADOS[0];
  const corrida = (conclusion: string | null, horas: number, status = "completed") => ({ status, conclusion, createdAt: new Date(AHORA - horas * 3_600_000).toISOString(), url: "https://github.com/x" });

  it("sin corridas: gris", () => expect(estadoDeWorkflow(w, null, AHORA).semaforo).toBe("gris"));
  it("corriendo: amarillo", () => expect(estadoDeWorkflow(w, corrida(null, 0.1, "in_progress"), AHORA).semaforo).toBe("amarillo"));
  it("la última falló: ROJO, aunque sea de hace rato", () => {
    const e = estadoDeWorkflow(w, corrida("failure", 20), AHORA);
    expect(e.semaforo).toBe("rojo");
    expect(e.texto).toContain("falló");
  });
  it("cancelada también es rojo (no corrió el chequeo)", () => expect(estadoDeWorkflow(w, corrida("cancelled", 2), AHORA).semaforo).toBe("rojo"));
  it("verde pero viejo (más de 1,5 veces su cadencia): amarillo — un canario que dejó de correr no avisa solo", () => {
    expect(estadoDeWorkflow(w, corrida("success", 37), AHORA).semaforo).toBe("amarillo");
    expect(estadoDeWorkflow(w, corrida("success", 30), AHORA).semaforo).toBe("verde");
  });
  it("vigila los tres que cuidan producción", () => {
    expect(WORKFLOWS_VIGILADOS.map((x) => x.archivo).sort()).toEqual(["auditoria-creditos.yml", "e2e-dueno.yml", "smoke-prod.yml"]);
    for (const x of WORKFLOWS_VIGILADOS) expect(readFileSync(join(__dirname, "..", "..", "..", ".github", "workflows", x.archivo), "utf8")).toMatch(/schedule:/);
  });
});

describe("lectura de GitHub: la pantalla nunca espera", () => {
  const guardado = (ts: number): EstadoGithub => ({ ts, corridas: { "smoke-prod.yml": { status: "completed", conclusion: "success", createdAt: "2026-12-18T13:00:00Z", url: null } }, error: null });
  const redisCon = (valor: EstadoGithub | null) => {
    const mem = new Map<string, string>(valor ? [[CACHE_KEY, JSON.stringify(valor)]] : []);
    return {
      mem,
      get: vi.fn(async (k: string) => mem.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
        if (args.includes("NX") && mem.has(k)) return null;
        mem.set(k, v);
        return "OK";
      }),
    };
  };

  it("apagado (stack de simulación): ni lee ni consulta", async () => {
    const redis = redisCon(null);
    const r = await estadoDeGithub(redis as never, { apagado: true, repo: "x/y", token: "" });
    expect(r.apagado).toBe(true);
    expect(redis.get).not.toHaveBeenCalled();
  });

  it("guardado fresco: lo devuelve y no consulta", async () => {
    const refrescar = vi.fn();
    const r = await estadoDeGithub(redisCon(guardado(AHORA - 60_000)) as never, { apagado: false, repo: "x/y", token: "", ahora: AHORA, refrescar });
    expect(r.corridas["smoke-prod.yml"]?.conclusion).toBe("success");
    expect(refrescar).not.toHaveBeenCalled();
  });

  it("guardado viejo: lo devuelve YA y refresca por detrás, una sola vez entre pedidos simultáneos", async () => {
    const redis = redisCon(guardado(AHORA - FRESCO_MS - 1));
    let soltar!: () => void;
    const refrescar = vi.fn(() => new Promise<EstadoGithub>((ok) => (soltar = () => ok({ ts: AHORA, corridas: {}, error: null }))));
    const [a, b] = await Promise.all([
      estadoDeGithub(redis as never, { apagado: false, repo: "x/y", token: "", ahora: AHORA, refrescar }),
      estadoDeGithub(redis as never, { apagado: false, repo: "x/y", token: "", ahora: AHORA, refrescar }),
    ]);
    expect(a.ts).toBe(AHORA - FRESCO_MS - 1); // respondió con lo guardado, sin esperar el refresco
    expect(b.ts).toBe(AHORA - FRESCO_MS - 1);
    await vi.waitFor(() => expect(refrescar).toHaveBeenCalledTimes(1));
    soltar();
    await vi.waitFor(() => expect(JSON.parse(redis.mem.get(CACHE_KEY)!).ts).toBe(AHORA));
  });

  it("si GitHub falla, se guarda el error CON la última corrida conocida", async () => {
    const redis = redisCon(guardado(AHORA - FRESCO_MS - 1));
    await estadoDeGithub(redis as never, { apagado: false, repo: "x/y", token: "", ahora: AHORA, refrescar: async () => { throw new Error("GitHub no respondió en 5 s"); } });
    await vi.waitFor(() => expect(JSON.parse(redis.mem.get(CACHE_KEY)!).error).toBe("GitHub no respondió en 5 s"));
    expect(JSON.parse(redis.mem.get(CACHE_KEY)!).corridas["smoke-prod.yml"].conclusion).toBe("success");
  });

  it("la primera vez (nada guardado): «consultando», sin esperar", async () => {
    const r = await estadoDeGithub(redisCon(null) as never, { apagado: false, repo: "x/y", token: "", ahora: AHORA, refrescar: () => new Promise(() => undefined) });
    expect(r.ts).toBeNull();
  });

  it("consulta la última corrida en main de cada workflow; un 404 no tapa a los demás", async () => {
    const fetchFalso = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("e2e-dueno")) return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ workflow_runs: [{ status: "completed", conclusion: "success", created_at: "2026-12-18T13:00:00Z", html_url: "https://github.com/r/1" }] }), { status: 200 });
    });
    const r = await consultarGithub("dueno/repo", "tok", fetchFalso as never);
    expect(fetchFalso.mock.calls[0][0]).toMatch(/^https:\/\/api\.github\.com\/repos\/dueno\/repo\/actions\/workflows\/[a-z-]+\.yml\/runs\?branch=main&per_page=1$/);
    expect(fetchFalso.mock.calls[0][1]?.headers).toMatchObject({ authorization: "Bearer tok" });
    expect(r.corridas["smoke-prod.yml"]).toEqual({ status: "completed", conclusion: "success", createdAt: "2026-12-18T13:00:00Z", url: "https://github.com/r/1" });
    expect(r.error).toContain("e2e-dueno.yml: GitHub respondió 404");
  });

  it("si ninguno responde, lanza (y la capa de arriba guarda el error)", async () => {
    await expect(consultarGithub("x/y", "", (async () => { throw new TypeError("fetch failed"); }) as never)).rejects.toThrow(/sin conexión con GitHub/);
  });
});

// ───────────────────────── métricas ─────────────────────────

describe("resumirMetricas", () => {
  const HORA = new Date("2026-12-18T14:00:00Z");
  const ANTES = new Date("2026-12-18T13:00:00Z");
  const fila = (hour: Date, organizationId: string | null, f: Partial<FilaDeMetrica> = {}): FilaDeMetrica => ({
    hour, organizationId, inbound: 0, botReplied: 0, humanReplied: 0, p50ReplyMs: null, sendFailed: 0, api5xx: 0, jobsFailed: 0, aiCostUsd: 0, ...f,
  });
  const filas = [
    fila(HORA, "mia", { inbound: 10, botReplied: 9, p50ReplyMs: 2000, aiCostUsd: 0.01 }),
    fila(ANTES, "mia", { inbound: 30, botReplied: 28, humanReplied: 2, p50ReplyMs: 9000, sendFailed: 1, aiCostUsd: 0.05 }),
    fila(HORA, "otra", { inbound: 5, botReplied: 5, p50ReplyMs: 1000 }),
    fila(HORA, "ajena", { inbound: 999, sendFailed: 50, p50ReplyMs: 60_000 }),
    fila(HORA, null, { inbound: 1044, api5xx: 3, jobsFailed: 1 }),
    fila(ANTES, null, { inbound: 30, api5xx: 2 }),
  ];
  const r = resumirMetricas(filas, new Set(["mia", "otra"]), HORA, new Map([["mia", "Mi Barbería"]]));

  it("los mensajes y el costo son SOLO de la marca del super admin (la org ajena no entra)", () => {
    expect(r.horaEnCurso.inbound).toBe(15);
    expect(r.ultimas24h.inbound).toBe(45);
    expect(r.ultimas24h.sendFailed).toBe(1);
    expect(r.porTenant.map((t) => t.organizationId)).toEqual(["mia", "otra"]);
  });

  it("5xx y jobs fallidos salen de la fila de plataforma", () => {
    expect(r.horaEnCurso).toMatchObject({ api5xx: 3, jobsFailed: 1 });
    expect(r.ultimas24h).toMatchObject({ api5xx: 5, jobsFailed: 1, horasConDatos: 2 });
  });

  it("hora en curso: la peor mediana de sus tenants; 24 h: la PEOR hora (no un promedio)", () => {
    expect(r.horaEnCurso.p50ReplyMs).toBe(2000);
    expect(r.ultimas24h.p50ReplyMs).toBe(9000);
  });

  it("por tenant: totales de 24 h, con su nombre, ordenado por volumen", () => {
    expect(r.porTenant[0]).toMatchObject({ organizationId: "mia", nombre: "Mi Barbería", inbound: 40, botReplied: 37, humanReplied: 2, sendFailed: 1, p50ReplyMs: 9000, aiCostUsd: 0.06 });
    expect(r.porTenant[1]).toMatchObject({ organizationId: "otra", nombre: "otra" });
  });

  it("sin filas: ceros y 0 horas con datos (la pantalla dice que no hubo tráfico, no se queda en blanco)", () => {
    const vacio = resumirMetricas([], new Set(["mia"]), HORA, new Map());
    expect(vacio.ultimas24h).toMatchObject({ inbound: 0, horasConDatos: 0, p50ReplyMs: null });
    expect(vacio.porTenant).toEqual([]);
  });
});

// ───────────────────────── consolidación, canario, general ─────────────────────────

describe("semáforos de la pantalla", () => {
  it("consolidación: nunca corrió = amarillo; más de 15 min = ROJO; al día = verde", () => {
    expect(estadoDeConsolidacion(null, AHORA).semaforo).toBe("amarillo");
    expect(estadoDeConsolidacion(AHORA - 20 * 60_000, AHORA)).toMatchObject({ semaforo: "rojo" });
    expect(estadoDeConsolidacion(AHORA - 4 * 60_000, AHORA).semaforo).toBe("verde");
  });

  it("canario: falló = rojo con el motivo; viejo = amarillo; sin datos = gris", () => {
    expect(estadoDelCanario({ ok: false, ts: AHORA - 60_000, detail: "saludo vacío/corto" }, AHORA)).toMatchObject({ semaforo: "rojo", texto: "Falló: saludo vacío/corto" });
    expect(estadoDelCanario({ ok: true, ts: AHORA - 40 * 60_000, detail: "ok" }, AHORA).semaforo).toBe("amarillo");
    expect(estadoDelCanario(null, AHORA).semaforo).toBe("gris");
  });

  it("el general es el peor: un solo rojo pinta todo de rojo", () => {
    expect(peorSemaforo(["verde", "gris", "rojo", "amarillo"])).toBe("rojo");
    expect(peorSemaforo(["verde", "amarillo"])).toBe("amarillo");
    expect(peorSemaforo(["verde", "gris"])).toBe("verde");
    expect(peorSemaforo(["gris", "gris"])).toBe("gris");
  });
});

describe("cableado", () => {
  it("el controlador está registrado y vive bajo /platform (con su guardián de plataforma)", () => {
    const mod = readFileSync(join(__dirname, "..", "src", "app.module.ts"), "utf8");
    expect(mod).toMatch(/\n\s+VigilanteController,/);
    const vig = readFileSync(join(__dirname, "..", "src", "platform", "vigilante.controller.ts"), "utf8");
    expect(vig).toContain('@Controller("platform/vigilante")');
    expect(vig).toContain("@UseGuards(PlatformGuard)");
  });
});
