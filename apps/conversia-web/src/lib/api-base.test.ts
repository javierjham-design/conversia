import { afterEach, describe, expect, it, vi } from "vitest";

import { apiBase, PROD_API_FALLBACK } from "./api-base";

/**
 * A dónde llama la web. La regla que se rompió en la prueba grande del 14-dic: un build con
 * `NEXT_PUBLIC_API_URL` VACÍA (definida, pero "") no es nulo, y con `??` la base quedaba en ""
 * → la página llamaba a su propio dominio (`localhost:3002/auth/register`, 404) sin un error.
 */
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("apiBase", () => {
  it("la variable de build manda cuando es una URL real", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.ejemplo.cl");
    expect(apiBase()).toBe("https://api.ejemplo.cl");
  });

  it("una variable VACÍA no deja la base en blanco (en el servidor cae a la API local, nunca a una URL relativa)", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    expect(apiBase()).toBe("http://localhost:4000");
  });

  it("una variable vacía en un dominio real del navegador usa la API pública", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    vi.stubGlobal("window", { location: { hostname: "app.conversia.cl" } });
    expect(apiBase()).toBe(PROD_API_FALLBACK);
  });

  it("localhost en el build no se cuela en un dominio real", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://localhost:4000");
    vi.stubGlobal("window", { location: { hostname: "conversia.cl" } });
    expect(apiBase()).toBe(PROD_API_FALLBACK);
  });

  it("en desarrollo local real, localhost sirve", () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    vi.stubGlobal("window", { location: { hostname: "localhost" } });
    expect(apiBase()).toBe("http://localhost:4000");
  });
});
