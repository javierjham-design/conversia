import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";

/**
 * «Continuar con Google» no muestra la marca de otro producto (revisión del 4-dic-2026).
 *
 * En app.conversia.cl/login el botón abría la pantalla de Google con «Ir a TuBot» y las
 * políticas de TuBot (la app de siempre es la de TuBot), y el botón respondía 400 «origin not
 * allowed». El panel de Conversia usa SOLO su app propia (`GOOGLE_CLIENT_ID_CONVERSIA`): si no
 * está, el botón no aparece. La consola del super admin (`?para=consola`) sigue con la de siempre.
 */

let entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
vi.mock("@conversia/config", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getEnv: () => entorno,
  brandFromOrigin: (o?: string) => (o && o.includes("conversia.cl") ? "conversia" : "tubot"),
}));

import { googleSignInClientId } from "@conversia/config";
import { AuthController } from "../src/auth/auth.controller";

const conversia = "https://app.conversia.cl";
const tubot = "https://www.tubot.cl";
const req = (origin: string, query: Record<string, string> = {}) => ({ headers: { origin }, query }) as unknown as Request;

let entradas: Array<{ email: string; brand: string }> = [];
const controlador = () =>
  new AuthController(
    { loginWithGoogle: async (email: string, brand: string) => (entradas.push({ email, brand }), { ok: true }) } as never,
    {} as never,
    {} as never,
    {} as never,
  );

let audDelToken = "";
let llamadasAGoogle = 0;
beforeEach(() => {
  entradas = [];
  llamadasAGoogle = 0;
  vi.stubGlobal("fetch", async () => {
    llamadasAGoogle++;
    return { ok: true, json: async () => ({ aud: audDelToken, email: "Ana@Gmail.com", email_verified: "true" }) };
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("googleSignInClientId — la app según marca y pantalla", () => {
  const env = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "conversia.apps" };
  const sinPropia = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
  it.each([
    ["panel de TuBot", env, "tubot", "panel", "tubot.apps"],
    ["panel de Conversia con su app", env, "conversia", "panel", "conversia.apps"],
    ["panel de Conversia SIN su app → no hay botón (nunca la de TuBot)", sinPropia, "conversia", "panel", ""],
    ["consola desde Conversia → la de siempre", sinPropia, "conversia", "consola", "tubot.apps"],
    ["consola desde TuBot", env, "tubot", "consola", "tubot.apps"],
  ] as const)("%s", (_t, e, marca, para, esperado) => {
    expect(googleSignInClientId(e, marca, para)).toBe(esperado);
  });
});

describe("GET /auth/google-config", () => {
  it("EL DEFECTO: el login de Conversia ya no recibe la app de TuBot", () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
    expect(controlador().googleConfig(req(conversia))).toEqual({ clientId: "" });
  });
  it("con la app de Conversia cargada, el botón vuelve con ESA app", () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "conversia.apps" };
    expect(controlador().googleConfig(req(conversia))).toEqual({ clientId: "conversia.apps" });
  });
  it("TuBot no cambia", () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
    expect(controlador().googleConfig(req(tubot))).toEqual({ clientId: "tubot.apps" });
  });
  it("la consola del super admin en app.conversia.cl sigue entrando con Google", () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
    expect(controlador().googleConfig(req(conversia, { para: "consola" }))).toEqual({ clientId: "tubot.apps" });
  });
});

describe("POST /auth/google — el token tiene que ser de la app de la marca", () => {
  const credential = "x".repeat(20);
  it("Conversia sin app propia: «no configurado», sin preguntarle a Google", async () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
    audDelToken = "tubot.apps";
    await expect(controlador().google({ credential }, req(conversia))).rejects.toBeInstanceOf(BadRequestException);
    expect(llamadasAGoogle).toBe(0);
    expect(entradas).toEqual([]);
  });
  it("un token de la app de TuBot NO abre una sesión de Conversia", async () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "conversia.apps" };
    audDelToken = "tubot.apps";
    await expect(controlador().google({ credential }, req(conversia))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(entradas).toEqual([]);
  });
  it("un token de la app de Conversia entra a Conversia", async () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "conversia.apps" };
    audDelToken = "conversia.apps";
    await controlador().google({ credential }, req(conversia));
    expect(entradas).toEqual([{ email: "ana@gmail.com", brand: "conversia" }]);
  });
  it("TuBot sigue entrando con su app", async () => {
    entorno = { GOOGLE_CLIENT_ID: "tubot.apps", GOOGLE_CLIENT_ID_CONVERSIA: "" };
    audDelToken = "tubot.apps";
    await controlador().google({ credential }, req(tubot));
    expect(entradas).toEqual([{ email: "ana@gmail.com", brand: "tubot" }]);
  });
});
