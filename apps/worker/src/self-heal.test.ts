import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { QUEUE_NAMES } from "@conversia/types";
import { configDeAutocorreccion, esReintentable, marcaDeReintento } from "./self-heal";

/**
 * VIGILANTE V4 (ADR-26) — las reglas del worker. Lo que más importa: qué se reintenta solo (un error
 * transitorio, una sola vez, con espera) y que un envío ambiguo no se reintente (podría duplicarle un
 * mensaje a un cliente).
 */
/** El código fuente con saltos de línea LF: con `core.autocrlf` (Windows) la copia de trabajo trae CRLF. */
const leerFuente = (archivo: string) => readFileSync(join(__dirname, archivo), "utf8").replace(/\r\n/g, "\n");
const AHORA = Date.parse("2026-12-19T15:00:00Z");
const fallo = (failedReason: string, haceMs = 5 * 60_000) => ({ failedReason, finishedOn: AHORA - haceMs });

describe("qué job se reintenta solo", () => {
  it("errores transitorios: timeout, conexión cortada, 429, 502, 503", () => {
    for (const m of ["Request timed out", "timeout after 30000ms", "ETIMEDOUT", "read ECONNRESET", "socket hang up", "Meta respondió 429 Too Many Requests", "502 Bad Gateway", "Service Unavailable (503)", "Anthropic overloaded"]) {
      expect(esReintentable(QUEUE_NAMES.inbound, fallo(m), AHORA), m).toBe(true);
    }
  });
  it("un error de lógica o de datos NO (reintentarlo daría el mismo error)", () => {
    for (const m of ["Cannot read properties of undefined", "Unique constraint failed", "400 Bad Request", "token inválido (190)"]) {
      expect(esReintentable(QUEUE_NAMES.inbound, fallo(m), AHORA), m).toBe(false);
    }
  });
  it("espera 2 min desde el fallo (el backoff): uno recién caído todavía no", () => {
    expect(esReintentable(QUEUE_NAMES.inbound, fallo("503", 30_000), AHORA)).toBe(false);
  });
  it("la cola de ENVÍO no reintenta timeouts: no se sabe si Meta entregó (sería un mensaje duplicado al cliente)", () => {
    expect(esReintentable(QUEUE_NAMES.outbound, fallo("Request timed out"), AHORA)).toBe(false);
    expect(esReintentable(QUEUE_NAMES.outbound, fallo("ECONNRESET"), AHORA)).toBe(false);
    expect(esReintentable(QUEUE_NAMES.outbound, fallo("503 Service Unavailable"), AHORA)).toBe(true);
    expect(esReintentable(QUEUE_NAMES.outbound, fallo("429"), AHORA)).toBe(true);
  });
  it("un fallo VIEJO no se reintenta: el turno de octubre que apareció en seco en producción (20-dic)", () => {
    // El conjunto de fallidos guarda fallos de meses. Reintentar un turno del agente de hace dos meses
    // le manda al cliente la respuesta a un mensaje viejo.
    expect(esReintentable(QUEUE_NAMES.agentTurn, fallo("Transaction already closed: timeout 5000 ms", 29 * 60_000), AHORA)).toBe(true);
    expect(esReintentable(QUEUE_NAMES.agentTurn, fallo("Transaction already closed: timeout 5000 ms", 31 * 60_000), AHORA)).toBe(false);
    const octubre = AHORA - Date.parse("2026-10-04T02:38:48Z");
    expect(esReintentable(QUEUE_NAMES.agentTurn, fallo("Transaction already closed: timeout 5000 ms", octubre), AHORA)).toBe(false);
  });
  it("lo ya anotado en el día (también EN SECO) no se vuelve a anotar cada minuto", () => {
    const src = leerFuente("self-heal.ts");
    const regla = src.slice(src.indexOf('id: "job_transitorio"'), src.indexOf('id: "turno_sin_responder"'));
    expect(regla).toMatch(/opsAction\.findMany\(\{ where: \{ rule: "job_transitorio", startedAt: \{ gte: new Date\(ahora - 24 \* HORA_MS\) \} \}/);
    expect(regla).toMatch(/if \(yaAnotados\.has\(target\)\) continue;/);
  });
  it("sin motivo o sin fecha de fallo, no", () => {
    expect(esReintentable(QUEUE_NAMES.inbound, { failedReason: null, finishedOn: AHORA - 600_000 }, AHORA)).toBe(false);
    expect(esReintentable(QUEUE_NAMES.inbound, { failedReason: "503", finishedOn: null }, AHORA)).toBe(false);
  });
});

describe("una sola vez por job", () => {
  it("la marca lleva cola, id y CUÁNDO se creó: un id que se repite es otro job", () => {
    expect(marcaDeReintento("inbound-messages", "17", 1_700_000_000_000)).toBe("conversia:selfheal:reintentado:inbound-messages:17:1700000000000");
    expect(marcaDeReintento("q", "17", 1)).not.toBe(marcaDeReintento("q", "17", 2));
  });
});

describe("configuración", () => {
  it("por defecto: EN SECO, topes del documento (50 reintentos, 20 turnos), cola de 500, api/worker/web", () => {
    const c = configDeAutocorreccion({});
    expect(c).toMatchObject({ autofix: false, railwayToken: "", colaMax: 500, topeReintentos: 50, topeTurnos: 20, servicios: ["api", "worker", "web"] });
    expect(c.colasReintentables).toContain(QUEUE_NAMES.outbound);
  });
  it("valores raros caen al seguro", () => {
    expect(configDeAutocorreccion({ VIGILANTE_TOPE_REINTENTOS: "muchos", VIGILANTE_COLA_MAX: "-3" })).toMatchObject({ topeReintentos: 50, colaMax: 500 });
    expect(configDeAutocorreccion({ VIGILANTE_AUTOFIX: "si" }).autofix).toBe(false);
  });
});

describe("límites del vigilante", () => {
  const fuente = leerFuente("self-heal.ts");
  it("la lista blanca es la del documento: seis reglas en el worker (+ el latido en la API)", () => {
    const ids = [...fuente.matchAll(/id: "([a-z_]+)",\n\s+tipo:/g)].map((m) => m[1]).sort();
    expect(ids).toEqual(["cola_atascada", "ia_degradada", "job_transitorio", "servicio_atrasado", "token_caido", "turno_sin_responder"]);
  });
  it("nunca toca un agente ni su prompt, ni escala réplicas", () => {
    expect(fuente).not.toMatch(/agentVersion\.(update|create|upsert|delete)|agent\.(update|create|upsert|delete)|UPDATE (agents|agent_versions)|systemPrompt|replicas|numReplicas/i);
  });
  it("el worker la arranca cada minuto y la apaga en el cierre", () => {
    const main = leerFuente("main.ts");
    expect(main).toMatch(/const stopSelfHeal = startSelfHeal\(connection\);/);
    expect(main).toMatch(/\n\s+stopSelfHeal\(\);/);
  });
});
