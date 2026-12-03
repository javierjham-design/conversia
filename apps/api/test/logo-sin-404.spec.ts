import { describe, expect, it } from "vitest";
import { SettingsController } from "../src/organizations/settings.controller";
import { runWithContext, type RequestContext } from "../src/tenancy/context";

/**
 * UNA CUENTA SIN LOGO NO ES UN ERROR.
 *
 * El panel pregunta por el logo en cada visita al mini-sitio. Sin logo —lo normal al empezar—
 * la API respondía 404 y el navegador lo dejaba en rojo en la consola cada vez. Con
 * `?siNoHay=vacio` responde 204 (no hay contenido, sin error). Sin el parámetro, como siempre:
 * no se le cambia la respuesta a nadie que ya dependa del 404.
 */

type Respuesta = { codigo: number | null; json: unknown; terminada: boolean; cabeceras: Record<string, string>; cuerpo: unknown };

function respuestaFalsa(): Respuesta & Record<string, any> {
  const r: any = { codigo: null, json: null, terminada: false, cabeceras: {}, cuerpo: null };
  r.status = (c: number) => ((r.codigo = c), r);
  r.json = (j: unknown) => ((r.cuerpo = j), (r.terminada = true), r);
  r.end = () => ((r.terminada = true), r);
  r.setHeader = (k: string, v: string) => ((r.cabeceras[k] = v), r);
  r.send = (b: unknown) => ((r.codigo ??= 200), (r.cuerpo = b), (r.terminada = true), r);
  return r;
}

function controlador(archivo: { mime: string; content: string } | null) {
  const tx = { file: { findFirst: async () => archivo } };
  const prisma: any = { withTenant: (_org: string, fn: any) => fn(tx) };
  return new SettingsController(prisma, {} as any);
}

const ctx: RequestContext = { userId: "u1", organizationId: "org1", roleCode: "owner", permissions: ["*"] };
const servir = (c: SettingsController, res: any, siNoHay?: string) => runWithContext(ctx, () => c.serveLogo(res, siNoHay));

describe("GET /settings/logo", () => {
  it("sin logo y con ?siNoHay=vacio → 204, sin cuerpo de error", async () => {
    const res = respuestaFalsa();
    await servir(controlador(null), res, "vacio");
    expect(res.codigo).toBe(204);
    expect(res.terminada).toBe(true);
    expect(res.cuerpo).toBeNull();
  });

  it("sin logo y SIN el parámetro → 404 como siempre (no se le cambia a nadie)", async () => {
    const res = respuestaFalsa();
    await servir(controlador(null), res);
    expect(res.codigo).toBe(404);
  });

  it("un valor cualquiera del parámetro no cuenta: solo `vacio`", async () => {
    const res = respuestaFalsa();
    await servir(controlador(null), res, "1");
    expect(res.codigo).toBe(404);
  });

  it("con logo → la imagen, con o sin el parámetro", async () => {
    const png = Buffer.from("89504e47", "hex").toString("base64");
    for (const p of [undefined, "vacio"]) {
      const res = respuestaFalsa();
      await servir(controlador({ mime: "image/png", content: png }), res, p);
      expect(res.codigo).toBe(200);
      expect(res.cabeceras["content-type"]).toBe("image/png");
    }
  });
});
