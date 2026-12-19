import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { motivoParaNoArrancarSinSecretoDePlataforma } from "../src/platform/platform.jwt";

// L5 (19-dic-2026) — en producción la API NO arranca si el Super Admin no tiene su propio secreto.
// Hasta acá solo se avisaba, y el secreto quedó vacío en Railway: el token de plataforma se firmaba
// con el JWT_SECRET de los tenants.

const prod = (SUPER_ADMIN_SESSION_SECRET: string, JWT_SECRET = "secreto-de-los-tenants") => ({ NODE_ENV: "production", SUPER_ADMIN_SESSION_SECRET, JWT_SECRET });

describe("L5 — secreto propio del Super Admin", () => {
  it("vacío en producción: no arranca, y el motivo dice qué cargar y dónde", () => {
    const m = motivoParaNoArrancarSinSecretoDePlataforma(prod(""));
    expect(m).toMatch(/SUPER_ADMIN_SESSION_SECRET vacío/);
    expect(m).toMatch(/servicio api/);
  });

  it("solo espacios cuenta como vacío", () => {
    expect(motivoParaNoArrancarSinSecretoDePlataforma(prod("   "))).toMatch(/vacío/);
  });

  it("igual al de los tenants: no arranca (es el mismo agujero con otro nombre)", () => {
    expect(motivoParaNoArrancarSinSecretoDePlataforma(prod("mismo", "mismo"))).toMatch(/igual a JWT_SECRET/);
  });

  it("propio y distinto: arranca", () => {
    expect(motivoParaNoArrancarSinSecretoDePlataforma(prod("otro-secreto-largo"))).toBeNull();
  });

  it("fuera de producción no frena a nadie (desarrollo y pruebas caen a JWT_SECRET)", () => {
    expect(motivoParaNoArrancarSinSecretoDePlataforma({ NODE_ENV: "development", SUPER_ADMIN_SESSION_SECRET: "", JWT_SECRET: "x" })).toBeNull();
    expect(motivoParaNoArrancarSinSecretoDePlataforma({ NODE_ENV: "test", SUPER_ADMIN_SESSION_SECRET: "", JWT_SECRET: "x" })).toBeNull();
  });

  it("el arranque de la API lo consulta ANTES de crear la app", () => {
    const main = readFileSync(join(__dirname, "../src/main.ts"), "utf8");
    const chequeo = main.indexOf("motivoParaNoArrancarSinSecretoDePlataforma(env)");
    const crear = main.indexOf("NestFactory.create");
    expect(chequeo).toBeGreaterThan(0);
    expect(chequeo).toBeLessThan(crear);
    expect(main).toMatch(/if \(sinSecretoDePlataforma\) throw new Error\(sinSecretoDePlataforma\)/);
  });

  it("el stack de simulación (NODE_ENV=production) trae su secreto de prueba, distinto del de tenants", () => {
    const env = readFileSync(join(__dirname, "../../../tools/sim/.env.sim"), "utf8");
    const valor = (k: string) => env.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1]?.trim() ?? "";
    expect(valor("NODE_ENV")).toBe("production");
    expect(motivoParaNoArrancarSinSecretoDePlataforma({ NODE_ENV: "production", SUPER_ADMIN_SESSION_SECRET: valor("SUPER_ADMIN_SESSION_SECRET"), JWT_SECRET: valor("JWT_SECRET") })).toBeNull();
  });
});
