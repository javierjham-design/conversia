import { describe, expect, it, vi } from "vitest";
import {
  RailwayCliente,
  autofixEncendido,
  cabezaDeMain,
  correrAutocorreccion,
  estaAtrasado,
  type DepsDelMotor,
  type FilaDeAccion,
  type ReglaDeAutocorreccion,
} from "@conversia/database";

/**
 * VIGILANTE V4 (ADR-26) — el motor de la autocorrección (`packages/database/src/autocorreccion.ts`).
 *
 * Una autocorrección que se pasa de la raya hace más daño que el problema: estas pruebas fijan el
 * tope de cada regla, el modo en seco, la degradación a alerta sin credenciales y el escalado a
 * crítico cuando lo que se hizo no resolvió.
 */
const T0 = Date.parse("2026-12-19T15:00:00Z");

function motor(opciones: { pendientes?: Array<{ id: string; rule: string; target: string; detail: string | null }> } = {}) {
  const filas: Array<FilaDeAccion & { startedAt: number }> = [];
  let reloj = T0;
  const marcadas: Array<{ id: string; resolved: boolean; escalada: boolean }> = [];
  const deps: DepsDelMotor & { filas: typeof filas; marcadas: typeof marcadas; avanzar(ms: number): void } = {
    filas,
    marcadas,
    avanzar: (ms) => void (reloj += ms),
    ahora: () => reloj,
    contar: async (rule, target, desde, soloReales) => filas.filter((f) => f.rule === rule && (!target || f.target === target) && f.startedAt >= desde.getTime() && f.result !== "omitido_tope" && (!soloReales || !f.dryRun)).length,
    yaOmitido: async (rule, target, desde) => filas.some((f) => f.rule === rule && f.target === target && f.result === "omitido_tope" && f.startedAt >= desde.getTime()),
    registrar: async (f) => void filas.push({ ...f, startedAt: reloj }),
    pendientes: async () => opciones.pendientes ?? [],
    marcar: async (id, resolved, escalada) => void marcadas.push({ id, resolved, escalada }),
    alertar: vi.fn(async () => undefined),
  };
  return deps;
}

function regla(over: Partial<ReglaDeAutocorreccion> = {}): ReglaDeAutocorreccion & { actuar: ReturnType<typeof vi.fn> } {
  return {
    id: "servicio_atrasado",
    tipo: "accion",
    tope: { max: 1, ventanaMs: 3_600_000, porTarget: true },
    verificarTrasMs: 300_000,
    detectar: async () => [{ target: "servicio/api", reason: "api corre un commit viejo" }],
    describir: (h: { target: string }) => `desplegar ${h.target}`,
    actuar: vi.fn(async () => ({ ok: true, detalle: "desplegado" })),
    resuelto: async () => true,
    ...over,
  } as never;
}

describe("el kill-switch VIGILANTE_AUTOFIX", () => {
  it("solo «true» actúa; vacío, «false» o cualquier typo es EN SECO", () => {
    expect(autofixEncendido("true")).toBe(true);
    expect(autofixEncendido(" TRUE ")).toBe(true);
    for (const v of [undefined, "", "false", "1", "si", "verdadero"]) expect(autofixEncendido(v)).toBe(false);
  });

  it("en seco: registra lo que HARÍA y no toca nada", async () => {
    const d = motor();
    const r0 = regla();
    const r = await correrAutocorreccion([r0], d, { autofix: false });
    expect(r0.actuar).not.toHaveBeenCalled();
    expect(r.enSeco).toBe(1);
    expect(d.filas[0]).toMatchObject({ result: "en_seco", dryRun: true, detail: "Haría: desplegar servicio/api" });
  });

  it("las reglas de ALERTA avisan también en seco (no tocan nada)", async () => {
    const d = motor();
    const alerta = regla({ id: "cola_atascada", tipo: "alerta", actuar: vi.fn(async () => ({ ok: true, detalle: "alerta crítica enviada" })) as never });
    await correrAutocorreccion([alerta], d, { autofix: false });
    expect(alerta.actuar).toHaveBeenCalledTimes(1);
    expect(d.filas[0]).toMatchObject({ result: "alerta", dryRun: false });
  });
});

describe("el tope", () => {
  it("la segunda acción dentro de la ventana NO se ejecuta, y deja una sola fila «omitido_tope»", async () => {
    const d = motor();
    const r0 = regla();
    await correrAutocorreccion([r0], d, { autofix: true });
    d.avanzar(60_000);
    await correrAutocorreccion([r0], d, { autofix: true });
    d.avanzar(60_000);
    await correrAutocorreccion([r0], d, { autofix: true });
    expect(r0.actuar).toHaveBeenCalledTimes(1);
    expect(d.filas.map((f) => f.result)).toEqual(["hecho", "omitido_tope"]);
  });

  it("pasada la ventana, vuelve a poder actuar", async () => {
    const d = motor();
    const r0 = regla();
    await correrAutocorreccion([r0], d, { autofix: true });
    d.avanzar(3_600_001);
    await correrAutocorreccion([r0], d, { autofix: true });
    expect(r0.actuar).toHaveBeenCalledTimes(2);
  });

  it("por target: dos servicios distintos tienen cada uno su tope", async () => {
    const d = motor();
    const r0 = regla({ detectar: async () => [{ target: "servicio/api", reason: "x" }, { target: "servicio/worker", reason: "x" }] });
    await correrAutocorreccion([r0], d, { autofix: true });
    expect(r0.actuar).toHaveBeenCalledTimes(2);
  });

  it("tope global (jobs): con 50 por hora, el 51 no se reintenta", async () => {
    const d = motor();
    const r0 = regla({ id: "job_transitorio", tope: { max: 50, ventanaMs: 3_600_000, porTarget: false }, detectar: async () => Array.from({ length: 60 }, (_, i) => ({ target: `cola/${i}`, reason: "503" })) });
    const r = await correrAutocorreccion([r0], d, { autofix: true });
    expect(r0.actuar).toHaveBeenCalledTimes(50);
    expect(r).toMatchObject({ hechas: 50, omitidas: 10 });
  });

  it("al encender la autocorrección, lo anotado en seco NO le quita el cupo a la primera acción real", async () => {
    const d = motor();
    const r0 = regla();
    await correrAutocorreccion([r0], d, { autofix: false });
    await correrAutocorreccion([r0], d, { autofix: true });
    expect(r0.actuar).toHaveBeenCalledTimes(1);
    expect(d.filas.map((f) => f.result)).toEqual(["en_seco", "hecho"]);
  });

  it("el tope cuenta también lo hecho en seco (así lo registrado en seco es lo que se habría hecho de verdad)", async () => {
    const d = motor();
    const r0 = regla();
    await correrAutocorreccion([r0], d, { autofix: false });
    await correrAutocorreccion([r0], d, { autofix: false });
    expect(d.filas.map((f) => f.result)).toEqual(["en_seco", "omitido_tope"]);
  });
});

describe("credenciales, fallos y escalado", () => {
  it("sin credenciales para actuar: se degrada a alerta (y no intenta)", async () => {
    const d = motor();
    const r0 = regla({ puedeActuar: () => false });
    await correrAutocorreccion([r0], d, { autofix: true });
    expect(r0.actuar).not.toHaveBeenCalled();
    expect(d.filas[0].result).toBe("degradado_a_alerta");
    expect(d.alertar).toHaveBeenCalledWith(expect.objectContaining({ severity: "warning" }));
  });

  it("la acción falla: fila «fallo» y alerta CRÍTICA con lo intentado", async () => {
    const d = motor();
    const r0 = regla({ actuar: vi.fn(async () => { throw new Error("Railway: Commit not found"); }) as never });
    const r = await correrAutocorreccion([r0], d, { autofix: true });
    expect(r.fallidas).toBe(1);
    expect(d.alertar).toHaveBeenCalledWith(expect.objectContaining({ severity: "critical", description: expect.stringContaining("Railway: Commit not found") }));
  });

  it("lo hecho queda para verificar a los N min", async () => {
    const d = motor();
    await correrAutocorreccion([regla()], d, { autofix: true });
    expect(d.filas[0].verifyAt?.getTime()).toBe(T0 + 300_000);
  });

  it("verificación: si resolvió se marca; si NO, se escala a crítico con lo intentado", async () => {
    const pendientes = [
      { id: "a1", rule: "servicio_atrasado", target: "servicio/api", detail: "desplegado X" },
      { id: "a2", rule: "worker_sin_latido", target: "servicio/worker", detail: "reiniciado" },
    ];
    const d = motor({ pendientes });
    const bien = regla({ detectar: async () => [] });
    const mal = regla({ id: "worker_sin_latido", detectar: async () => [], resuelto: async () => false });
    const r = await correrAutocorreccion([bien, mal], d, { autofix: true });
    expect(d.marcadas).toEqual([{ id: "a1", resolved: true, escalada: false }, { id: "a2", resolved: false, escalada: true }]);
    expect(r).toMatchObject({ resueltas: 1, escaladas: 1 });
    expect(d.alertar).toHaveBeenCalledWith(expect.objectContaining({ severity: "critical", summary: "La autocorrección no resolvió: worker_sin_latido (servicio/worker)", description: expect.stringContaining("reiniciado") }));
  });

  it("una regla que revienta al detectar no frena a las demás", async () => {
    const d = motor();
    const rota = regla({ id: "rota", detectar: async () => { throw new Error("Redis caído"); } });
    const sana = regla();
    const r = await correrAutocorreccion([rota, sana], d, { autofix: true });
    expect(sana.actuar).toHaveBeenCalled();
    expect(r.errores[0]).toContain("Redis caído");
  });
});

describe("¿un servicio está atrás de main?", () => {
  const cabeza = { sha: "b".repeat(40), fecha: T0 - 3_600_000 };
  const d = (status: string, commit: string | null) => ({ id: `d-${status}`, status, createdAt: "x", commitHash: commit });
  it("corre el último commit: al día", () => expect(estaAtrasado([d("SUCCESS", cabeza.sha)], cabeza, T0).atrasado).toBe(false));
  it("corre uno viejo y main tiene más de 30 min: atrasado", () => {
    const e = estaAtrasado([d("SUCCESS", "a".repeat(40))], cabeza, T0);
    expect(e).toMatchObject({ atrasado: true, motivo: "corre aaaaaaaa y main está en bbbbbbbb" });
  });
  it("un merge de hace 10 min se está desplegando solo: no se toca", () => expect(estaAtrasado([d("SUCCESS", "a".repeat(40))], { ...cabeza, fecha: T0 - 600_000 }, T0).atrasado).toBe(false));
  it("hay un despliegue en curso: no se toca", () => expect(estaAtrasado([d("BUILDING", cabeza.sha), d("SUCCESS", "a".repeat(40))], cabeza, T0).atrasado).toBe(false));
  it("el último despliegue falló y el vivo es viejo: atrasado (se reintenta, con tope)", () => expect(estaAtrasado([d("FAILED", cabeza.sha), d("SUCCESS", "a".repeat(40))], cabeza, T0).atrasado).toBe(true));
});

describe("cliente de Railway", () => {
  function fetchFalso(respuestas: unknown[]) {
    const llamadas: Array<{ url: string; init: RequestInit }> = [];
    const f = vi.fn(async (url: string, init: RequestInit) => {
      llamadas.push({ url, init });
      return new Response(JSON.stringify(respuestas.shift()), { status: 200 });
    });
    return { f: f as unknown as typeof fetch, llamadas };
  }

  it("usa la cabecera Project-Access-Token (token de proyecto), no Bearer", async () => {
    const { f, llamadas } = fetchFalso([{ data: { projectToken: { projectId: "p1", environmentId: "e1" } } }]);
    await new RailwayCliente("tok", "https://railway.test/graphql", f).contexto();
    expect((llamadas[0].init.headers as Record<string, string>)["Project-Access-Token"]).toBe("tok");
    expect((llamadas[0].init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("despliega el commit CONCRETO de main (sin commitSha Railway redespliega el viejo)", async () => {
    const { f, llamadas } = fetchFalso([{ data: { serviceInstanceDeployV2: "dep-9" } }]);
    expect(await new RailwayCliente("t", "u", f).desplegarCommit("s1", "e1", "abc")).toBe("dep-9");
    const cuerpo = JSON.parse(String(llamadas[0].init.body));
    expect(cuerpo.query).toContain("serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha)");
    expect(cuerpo.variables).toEqual({ serviceId: "s1", environmentId: "e1", commitSha: "abc" });
  });

  it("reinicia con deploymentRestart y lee el commit de cada despliegue desde meta", async () => {
    const { f, llamadas } = fetchFalso([{ data: { deploymentRestart: true } }, { data: { deployments: { edges: [{ node: { id: "d1", status: "SUCCESS", createdAt: "x", meta: { commitHash: "abc" } } }] } } }]);
    const c = new RailwayCliente("t", "u", f);
    await c.reiniciar("d1");
    expect(JSON.parse(String(llamadas[0].init.body)).query).toContain("deploymentRestart(id: $id)");
    expect(await c.despliegues({ projectId: "p", serviceId: "s", environmentId: "e" })).toEqual([{ id: "d1", status: "SUCCESS", createdAt: "x", commitHash: "abc" }]);
  });

  it("Railway responde 200 con errors (p. ej. token inválido): lanza con el mensaje", async () => {
    const { f } = fetchFalso([{ errors: [{ message: "Not Authorized" }] }]);
    await expect(new RailwayCliente("t", "u", f).contexto()).rejects.toThrow("Railway: Not Authorized");
  });

  it("la cabeza de main sale de GitHub con su fecha", async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ sha: "abc", commit: { committer: { date: "2026-12-19T14:00:00Z" } } }), { status: 200 }));
    expect(await cabezaDeMain("dueno/repo", { fetchImpl: f as never })).toEqual({ sha: "abc", fecha: Date.parse("2026-12-19T14:00:00Z") });
  });
});
