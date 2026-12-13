import { afterEach, describe, expect, it } from "vitest";
import { graphBaseUrl, graphUrl, withAppSecretProof } from "@conversia/config";

/**
 * EL GRAPH DE JUGUETE SOLO EN EL STACK DE SIMULACIÓN (prelanzamiento, 12-dic-2026).
 *
 * `META_GRAPH_BASE_URL` deja que las pruebas de carga apunten las llamadas a Meta a un Graph de
 * juguete. Lo que no puede pasar: que una variable mal puesta en producción mande los tokens de los
 * clientes a un dominio de afuera. Solo se acepta un host interno; todo lo demás va a Meta.
 */
const original = process.env.META_GRAPH_BASE_URL;
afterEach(() => {
  if (original === undefined) delete process.env.META_GRAPH_BASE_URL;
  else process.env.META_GRAPH_BASE_URL = original;
});

const META = "https://graph.facebook.com";

describe("graphBaseUrl", () => {
  it("sin la variable, Meta", () => {
    delete process.env.META_GRAPH_BASE_URL;
    expect(graphBaseUrl()).toBe(META);
    expect(graphUrl(`${META}/v21.0/123/messages`)).toBe(`${META}/v21.0/123/messages`);
  });

  it.each(["http://mock-graph:4022", "http://localhost:4022", "http://127.0.0.1:4022/"])("acepta un host interno: %s", (base) => {
    process.env.META_GRAPH_BASE_URL = base;
    expect(graphUrl(`${META}/v21.0/123/messages?x=1`)).toBe(`${base.replace(/\/$/, "")}/v21.0/123/messages?x=1`);
  });

  it.each(["https://evil.example.com", "http://graph.facebook.com.evil.io", "http://10.0.0.5.nip.io", "no es una url"])("ignora un host de afuera: %s → Meta", (base) => {
    process.env.META_GRAPH_BASE_URL = base;
    expect(graphBaseUrl()).toBe(META);
  });

  it("solo reescribe URLs de Graph, nada más", () => {
    process.env.META_GRAPH_BASE_URL = "http://mock-graph:4022";
    expect(graphUrl("https://www.facebook.com/v21.0/dialog/oauth")).toBe("https://www.facebook.com/v21.0/dialog/oauth");
  });

  it("withAppSecretProof también pasa por la base", () => {
    process.env.META_GRAPH_BASE_URL = "http://mock-graph:4022";
    expect(withAppSecretProof(`${META}/v21.0/me?fields=id`, "tok", "secreto")).toMatch(/^http:\/\/mock-graph:4022\/v21\.0\/me\?fields=id&appsecret_proof=/);
  });
});
