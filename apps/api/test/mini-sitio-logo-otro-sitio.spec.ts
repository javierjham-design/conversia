import { describe, expect, it } from "vitest";
import { PublicController } from "../src/public/public.controller";

/**
 * EL LOGO DEL MINI-SITIO SE TIENE QUE PODER MOSTRAR DESDE OTRO SITIO (revisión prelanzamiento,
 * 7-dic-2026).
 *
 * La página pública vive en conversia.cl y el logo lo sirve la API desde su propio dominio. Helmet
 * le pone `Cross-Origin-Resource-Policy: same-site` a toda la API, y el navegador bloqueaba el
 * `<img>`: el logo de cada mini-sitio publicado salía roto. Se prueba contra la respuesta del
 * controlador: la cabecera que lo permite tiene que salir CON la imagen, y nunca en un 404.
 */

function respuestaFalsa() {
  const r: any = { codigo: null as number | null, cabeceras: {} as Record<string, string>, cuerpo: null as unknown };
  r.status = (c: number) => ((r.codigo = c), r);
  r.json = (j: unknown) => ((r.cuerpo = j), r);
  r.setHeader = (k: string, v: string) => ((r.cabeceras[k.toLowerCase()] = v), r);
  r.send = (b: unknown) => ((r.codigo ??= 200), (r.cuerpo = b), r);
  return r;
}

function controlador(org: unknown, archivo: unknown) {
  const prisma: any = { admin: { organization: { findUnique: async () => org }, file: { findFirst: async () => archivo } } };
  return new PublicController(prisma, {} as any, {} as any, {} as any);
}

const publicada = { id: "org1", brand: "conversia", settings: { miniSite: { enabled: true } } };
const logo = { mime: "image/png", content: Buffer.from("png").toString("base64") };

describe("GET /public/n/:slug/logo", () => {
  it("publicado y con logo: la imagen sale con CORP cross-origin (si no, el <img> de conversia.cl se bloquea)", async () => {
    const res = respuestaFalsa();
    await controlador(publicada, logo).miniSiteLogo("clinica", res);
    expect(res.codigo).toBe(200);
    expect(res.cabeceras["content-type"]).toBe("image/png");
    expect(res.cabeceras["cross-origin-resource-policy"]).toBe("cross-origin");
  });

  it("sin publicar: 404 y sin abrir nada a otros sitios", async () => {
    const res = respuestaFalsa();
    await controlador({ ...publicada, settings: { miniSite: { enabled: false } } }, logo).miniSiteLogo("clinica", res);
    expect(res.codigo).toBe(404);
    expect(res.cabeceras["cross-origin-resource-policy"]).toBeUndefined();
  });
});
