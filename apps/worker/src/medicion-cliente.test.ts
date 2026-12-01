import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cifradoDelDataset } from "./capi";

/* MEDICIÓN DEL CLIENTE — que cada negocio conecte SU Pixel y SU conjunto de datos.
 *
 * Lo que se protege acá es, sobre todo, lo que NO se hace: no mandar `Lead` desde el navegador
 * (contaría el doble), no cruzar los tokens de dos puntos de conexión distintos y no publicar
 * el token de nadie. */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8");

describe("qué token propio usa cada evento", () => {
  it("un evento del CRM usa el token del CRM", () => {
    expect(cifradoDelDataset(true, "crm", "general")).toBe("crm");
  });

  it("y si no hay uno del CRM, cae al general", () => {
    // El caso normal: el cliente tiene UN conjunto de datos y cargó un token.
    expect(cifradoDelDataset(true, null, "general")).toBe("general");
  });

  it("un evento que NO es del CRM usa el general", () => {
    expect(cifradoDelDataset(false, "crm", "general")).toBe("general");
  });

  it("y NUNCA el del CRM, aunque sea el único que haya", () => {
    // Son puntos de conexión distintos: Meta rechaza el token cruzado, así que mandarlo
    // igual solo cambia un error claro («falta el token») por uno de Meta.
    expect(cifradoDelDataset(false, "crm", null)).toBeNull();
  });

  it("sin ninguno, no hay token propio", () => {
    expect(cifradoDelDataset(true, null, null)).toBeNull();
    expect(cifradoDelDataset(false, null, null)).toBeNull();
  });
});

describe("el token del cliente no sale del servidor", () => {
  const api = leer("apps", "api", "src", "integrations", "meta.controller.ts");
  const publico = leer("apps", "api", "src", "public", "public.controller.ts");

  it("la respuesta del mapeo descarta los dos ids de credencial", () => {
    // Si un día alguien devuelve `row` entero, el id de la credencial viaja al navegador.
    const descartes = api.match(/const \{ crmDatasetCredentialId, datasetCredentialId, \.\.\.rest \} = row;/g);
    expect(descartes?.length, "GET y PUT tienen que descartar ambos").toBe(2);
    expect(api).toContain("hasDatasetToken: Boolean(datasetCredentialId)");
  });

  it("el mini-sitio público pide SOLO el pixel, no el dataset ni el token", () => {
    // El endpoint es público y cacheable: lo que salga por acá es visible para cualquiera.
    const sel = publico.match(/metaEventMapping[\s\S]{0,200}?select: \{([^}]*)\}/);
    expect(sel, "no se encontró la consulta del mini-sitio").toBeTruthy();
    const campos = sel![1]!;
    expect(campos).toContain("pixelId");
    expect(campos).not.toContain("Credential");
    expect(campos).not.toContain("datasetId");
  });
});

describe("el Pixel del negocio en su mini-sitio", () => {
  const comp = leer("apps", "conversia-web", "src", "components", "PixelDelCliente.tsx");
  const pagina = leer("apps", "conversia-web", "src", "app", "n", "[slug]", "page.tsx");

  it("manda PageView y Contact", () => {
    expect(comp).toContain('"trackSingle", pixelId, "PageView"');
    expect(comp).toContain('"trackSingle", pixelId, "Contact"');
  });

  it("usa trackSingle y NUNCA track: `track` va a TODOS los pixeles de la página", () => {
    // Con `track`, si alguna vez el nuestro quedara encendido en esta página, las visitas de
    // un cliente irían a nuestro conjunto de datos y las nuestras al suyo — y nada se vería
    // roto. `trackSingle` nombra el destino, así que eso no puede pasar.
    expect(comp).not.toMatch(/fbq\?\.\("track",/);
  });

  it("y NO manda Lead: un clic no es un cliente", () => {
    // El `Lead` lo manda el servidor cuando la conversación existe de verdad. Si los dos lo
    // mandaran, el negocio vería el doble de clientes y ajustaría su pauta contra eso.
    expect(comp).not.toMatch(/"Lead"/);
  });

  it("no carga nada sin un ID de solo dígitos", () => {
    expect(comp).toMatch(/\^\[0-9\]\{8,24\}\$/);
    expect(comp).toMatch(/if \(!pixelId \|\| !\/\^\[0-9\]\{8,24\}\$\/\.test\(pixelId\)\) return;/);
  });

  it("está montado en el mini-sitio, y no comentado", () => {
    // Sin esto, todo lo anterior es un componente que nadie usa. Y `toContain` no alcanza:
    // comentar la línea la deja igual de presente en el archivo, así que el montaje tiene que
    // ser una línea de JSX de verdad — lo cazó una mutación que comentaba el montaje.
    const montaje = pagina.split("\n").filter((l) => /^\s*<PixelDelCliente\b/.test(l.trim() ? l : ""));
    expect(montaje.length, "el montaje tiene que ser JSX vivo, no un comentario").toBe(1);
    expect(montaje[0]).toContain("pixelId={site.pixelId}");
    expect(pagina).toContain('import { PixelDelCliente } from "@/components/PixelDelCliente"');
  });

  it("el Pixel de CONVERSIA no puede encenderse en el mini-sitio de un cliente", () => {
    // `MarketingPixel` vive en el layout RAÍZ, así que se monta en todas las páginas: lo que lo
    // mantiene fuera del mini-sitio no es dónde está montado, es la lista blanca. Mirar que la
    // página no lo mencione pasaría siempre y no probaría nada.
    const cons = leer("apps", "conversia-web", "src", "lib", "consentimiento.ts");
    const lista = cons.match(/RUTAS_DE_MARKETING = \[([^\]]*)\]/);
    expect(lista, "no se encontró la lista blanca").toBeTruthy();
    expect(lista![1]).not.toContain("/n");
    // Y la comparación tiene que ser EXACTA: con un `startsWith`, "/" dejaría pasar «/n/x».
    expect(cons).toContain("RUTAS_DE_MARKETING.some((r) => limpio === r)");
  });
});

describe("la CSP deja pasar el respaldo del pixel", () => {
  it("www.facebook.com está en img-src", () => {
    const cfg = leer("apps", "conversia-web", "next.config.mjs");
    // La DIRECTIVA, no el comentario que la explica: hay varias líneas con «img-src».
    const img = cfg.split("\n").find((l) => /^\s*`img-src/.test(l));
    expect(img, "no se encontró la directiva img-src").toBeTruthy();
    expect(img).toContain("https://www.facebook.com");
  });
});
