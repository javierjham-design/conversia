import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { conRefDeAtribucion, esElBotVendedor, refDeLaConversacion, type DepsDelRef } from "./atribucion-vendedor";

// L2 (19-dic-2026) — los enlaces del bot vendedor salen con el `ref` de su conversación.

function depsFalsas(previo: Record<string, string> = {}, chocar = 0) {
  const refs = new Map<string, string>(Object.entries(previo)); // conversationId → ref
  const usados = new Set(refs.values());
  let choques = chocar;
  const deps: DepsDelRef = {
    vigente: async (_org, conv) => refs.get(conv) ?? null,
    crear: async (_org, conv, ref) => {
      if (choques > 0 || usados.has(ref)) {
        choques--;
        return false;
      }
      usados.add(ref);
      refs.set(conv, ref);
      return true;
    },
  };
  return { deps, refs };
}

describe("L2 — quién es el bot vendedor", () => {
  it("la org y el agente de VIGILANTE_VENDEDOR, y nadie más", () => {
    expect(esElBotVendedor("tubot", "conversia-ventas", "tubot/conversia-ventas")).toBe(true);
    expect(esElBotVendedor("tubot", "comercial", "tubot/conversia-ventas")).toBe(false);
    expect(esElBotVendedor("otra", "conversia-ventas", "tubot/conversia-ventas")).toBe(false);
    expect(esElBotVendedor("tubot", "conversia-ventas", "")).toBe(false);
    expect(esElBotVendedor(null, undefined, "tubot/conversia-ventas")).toBe(false);
  });
});

describe("L2 — un ref por conversación", () => {
  it("si la conversación ya tiene uno vigente, es ese", async () => {
    const { deps } = depsFalsas({ "conv-1": "abcd2345" });
    expect(await refDeLaConversacion("org", "conv-1", new Date(), deps)).toBe("abcd2345");
  });

  it("si no, crea uno nuevo y lo reusa en el turno siguiente", async () => {
    const { deps } = depsFalsas();
    const r1 = await refDeLaConversacion("org", "conv-2", new Date(), deps);
    expect(r1).toMatch(/^[2-9a-hjkmnp-z]{8}$/);
    expect(await refDeLaConversacion("org", "conv-2", new Date(), deps)).toBe(r1);
  });

  it("un choque de llave (improbable) se reintenta con otro", async () => {
    const { deps } = depsFalsas({}, 2);
    expect(await refDeLaConversacion("org", "conv-3", new Date(), deps)).toMatch(/^[2-9a-hjkmnp-z]{8}$/);
  });

  it("cinco choques seguidos: error (el turno manda el enlace sin ref, ver agent-turn)", async () => {
    const { deps } = depsFalsas({}, 5);
    await expect(refDeLaConversacion("org", "conv-4", new Date(), deps)).rejects.toThrow(/5 intentos/);
  });
});

describe("L2 — la respuesta del bot lleva el ref", () => {
  it("con enlaces a /precios o /crear, los completa con el ref de la conversación", async () => {
    const { deps } = depsFalsas({ "conv-1": "abcd2345" });
    const t = await conRefDeAtribucion("org", "conv-1", "Mira los planes en https://conversia.cl/precios?utm_source=meta 👇", deps);
    expect(t).toBe("Mira los planes en https://conversia.cl/precios?utm_source=meta&ref=abcd2345 👇");
  });

  it("sin enlaces no crea nada", async () => {
    const { deps, refs } = depsFalsas();
    expect(await conRefDeAtribucion("org", "conv-9", "Hola, ¿en qué te ayudo?", deps)).toBe("Hola, ¿en qué te ayudo?");
    expect(refs.size).toBe(0);
  });

  it("agent-turn lo aplica SOLO al bot vendedor y, si falla, manda el enlace sin ref", () => {
    const src = readFileSync(join(__dirname, "agent-turn.ts"), "utf8");
    expect(src).toMatch(/if \(result\.reply && esElBotVendedor\(org\?\.slug, agent\.slug\)\)/);
    expect(src).toMatch(/conRefDeAtribucion\(organizationId, conversationId, sinRef\)\.catch/);
    // Y antes de persistir la respuesta (el único punto de creación del mensaje del agente).
    expect(src.indexOf("conRefDeAtribucion(")).toBeLessThan(src.indexOf("ÚNICO punto de creación del message"));
  });
});
