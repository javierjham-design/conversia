import { describe, expect, it } from "vitest";
import { CLAVE_NONCE_META, guardarNonceMeta, leerNonceMeta, mensajeDeVueltaMeta, tomarNonceMeta } from "./oauth-meta";
import { rutaDeVuelta } from "./oauth-meta-vuelta";

/** «Conectar con Meta» ligado a este navegador y sus vueltas (prelanzamiento, 12-dic-2026). */
function almacenFalso() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

describe("el nonce vive en esta pestaña y sirve una vez", () => {
  it("guardar → leer (sin borrar) → tomar (borra)", () => {
    const a = almacenFalso();
    guardarNonceMeta("nonce-1", a);
    expect(a.m.get(CLAVE_NONCE_META)).toBe("nonce-1");
    expect(leerNonceMeta(a)).toBe("nonce-1");
    expect(leerNonceMeta(a)).toBe("nonce-1"); // pasar por el login no lo pierde
    expect(tomarNonceMeta(a)).toBe("nonce-1");
    expect(tomarNonceMeta(a)).toBeNull();
  });

  it("sin almacenamiento no revienta", () => {
    expect(leerNonceMeta(null)).toBeNull();
    expect(tomarNonceMeta(null)).toBeNull();
    expect(() => guardarNonceMeta("x", null)).not.toThrow();
  });
});

describe("toda vuelta de Meta tiene su frase", () => {
  it.each([
    ["denied", undefined, "Cancelaste la conexión en Meta. Cuando quieras, vuelve a intentarlo."],
    ["invalid", undefined, "La conexión tardó demasiado o se abrió en otro navegador. Vuelve a intentarlo desde aquí."],
    ["ok", 0, "Meta no nos entregó ninguna página. Revisa que seas administrador de la página y que esté vinculada a tu Instagram profesional, y vuelve a conectar."],
  ] as const)("meta=%s (%s páginas)", (meta, paginas, frase) => {
    expect(mensajeDeVueltaMeta(meta, paginas)).toBe(frase);
  });

  it("permisos y error siguen diciendo qué hacer", () => {
    expect(mensajeDeVueltaMeta("permisos")).toMatch(/acepta los de mensajes/);
    expect(mensajeDeVueltaMeta("error")).toMatch(/Reintenta/);
  });

  it("ok con páginas, o sin vuelta, no dice nada (se cargan las páginas)", () => {
    expect(mensajeDeVueltaMeta("ok", 2)).toBeNull();
    expect(mensajeDeVueltaMeta("ok")).toBeNull();
    expect(mensajeDeVueltaMeta(null)).toBeNull();
  });
});

describe("a dónde vuelve /oauth/meta", () => {
  it.each([
    ["/canales", "ok", "/canales?meta=ok"],
    [null, "invalid", "/canales?meta=invalid"],
    ["https://sitio-falso.cl", "ok", "/canales?meta=ok"],
    ["//otro-host", "ok", "/canales?meta=ok"],
    ["/../admin", "ok", "/canales?meta=ok"],
    ["/canales", "<script>", "/canales?meta=error"],
  ] as const)("retorno %s + %s → %s", (retorno, resultado, destino) => {
    expect(rutaDeVuelta(retorno, resultado)).toBe(destino);
  });
});
