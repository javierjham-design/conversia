import { describe, expect, it, vi } from "vitest";

import { cookieDeHuella, COOKIE_HUELLA, leerHuellaGuardada, obtenerHuella } from "./huella-generador";

/**
 * L3 — la huella que le permite a la API contar por navegador y no por IP. Lo que no puede pasar:
 * que la huella bloquee el borrador. Sin cookies, sin red o con la API caída, el borrador sigue.
 */
const HUELLA = "AbCdEfGhIjKlMnOp.0123456789abcdefghij_-";
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

describe("huella del generador", () => {
  it("lee la guardada entre otras cookies", () => {
    expect(leerHuellaGuardada(`a=1; ${COOKIE_HUELLA}=${encodeURIComponent(HUELLA)}; b=2`)).toBe(HUELLA);
  });

  it("una cookie con otra forma no se usa", () => {
    expect(leerHuellaGuardada(`${COOKIE_HUELLA}=cualquier-cosa`)).toBeNull();
    expect(leerHuellaGuardada("")).toBeNull();
  });

  it("la cookie dura un año, es de este sitio y es Secure en https", () => {
    const c = cookieDeHuella(HUELLA, true);
    expect(c).toMatch(/Max-Age=31536000/);
    expect(c).toMatch(/SameSite=Lax/);
    expect(c).toMatch(/; Secure$/);
    expect(cookieDeHuella(HUELLA, false)).not.toMatch(/Secure/);
  });

  it("con una guardada no le pide otra a la API", async () => {
    const pedir = vi.fn();
    const doc = { cookie: `${COOKIE_HUELLA}=${encodeURIComponent(HUELLA)}` };
    expect(await obtenerHuella("http://api", doc, pedir as never, true)).toBe(HUELLA);
    expect(pedir).not.toHaveBeenCalled();
  });

  it("sin guardada la pide y la guarda", async () => {
    const pedir = vi.fn(async () => ok({ huella: HUELLA }));
    const doc = { cookie: "" };
    expect(await obtenerHuella("http://api", doc, pedir as never, true)).toBe(HUELLA);
    expect(pedir).toHaveBeenCalledWith("http://api/public/crear/huella");
    expect(doc.cookie).toMatch(new RegExp(`^${COOKIE_HUELLA}=`));
  });

  it("si la API falla, responde raro o no hay red: null, nunca un error", async () => {
    expect(await obtenerHuella("http://api", { cookie: "" }, (async () => ({ ok: false, status: 500 })) as never, true)).toBeNull();
    expect(await obtenerHuella("http://api", { cookie: "" }, (async () => ok({ huella: 42 })) as never, true)).toBeNull();
    expect(
      await obtenerHuella("http://api", { cookie: "" }, (async () => {
        throw new TypeError("Failed to fetch");
      }) as never, true),
    ).toBeNull();
    expect(await obtenerHuella("http://api", undefined, vi.fn() as never, true)).toBeNull();
  });
});
