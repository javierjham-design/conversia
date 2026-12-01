import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENTOS_DEL_NAVEGADOR, cargarPixel, medir, nuevoEventId, pixelListo, rubroDeRuta } from "./pixel";
import { RUTAS_DE_MARKETING, esRutaDeMarketing } from "./consentimiento";

/**
 * M1 — EL PIXEL: DÓNDE MIDE, DÓNDE NO, Y POR QUÉ NO PUEDE CONTAR DOS VECES.
 *
 * Tres cosas que se rompen sin que nada falle a la vista:
 *
 *  1. **Medir donde no corresponde.** El panel y el mini-sitio público de cada cliente (`/n/*`)
 *     no son nuestro embudo: ahí el visitante es el cliente final de NUESTRO cliente. Cargar el
 *     Pixel ahí es mandarle a Meta el tráfico de un tercero, y la página se ve idéntica.
 *  2. **Inicializar el Pixel dos veces.** Meta cuenta dos `PageView` por visita y el embudo del
 *     anuncio queda con el doble de entradas y la mitad de la conversión.
 *  3. **Mandar un evento sin `event_id`.** El navegador y el servidor mandan el mismo hito a
 *     propósito; sin el id compartido, Meta cuenta cada conversión dos veces y el costo por
 *     adquisición que se ve en el panel —el número con que se decide cuánto invertir— sale a la
 *     mitad del real.
 */

const RAIZ = join(__dirname, "..", "..");
const leer = (p: string) => readFileSync(join(RAIZ, p), "utf8").replace(/\r\n/g, "\n");
/** Sin comentarios: estos archivos NOMBRAN lo que prohíben y se cazarían a sí mismos. */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

type Llamada = unknown[];

/** Un `window` mínimo: el entorno de estas pruebas es node y cada una inyecta lo que necesita. */
function montarVentana() {
  const llamadas: Llamada[] = [];
  const scripts: { async?: boolean; src?: string }[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = g;
  g.document = {
    head: { appendChild: (s: { async?: boolean; src?: string }) => scripts.push(s) },
    createElement: () => ({}) as Record<string, unknown>,
    cookie: "",
  };
  g.location = { protocol: "https:" };
  // El stub de Meta encola; acá se registran las llamadas para poder mirarlas.
  (g as { fbq?: unknown }).fbq = undefined;
  (g as { _fbq?: unknown })._fbq = undefined;
  (g as { __cvPixelId?: unknown }).__cvPixelId = undefined;
  return { llamadas, scripts };
}

function espiarFbq(llamadas: Llamada[]) {
  const g = globalThis as unknown as { fbq?: (...a: unknown[]) => void };
  const real = g.fbq!;
  g.fbq = (...a: unknown[]) => {
    llamadas.push(a);
    real(...a);
  };
}

afterEach(() => {
  const g = globalThis as unknown as Record<string, unknown>;
  for (const k of ["window", "document", "location", "fbq", "_fbq", "__cvPixelId"]) delete g[k];
});

describe("dónde mide y dónde NO", () => {
  it("la lista de rutas de marketing es la MISMA que la de las cabeceras", () => {
    // `next.config.mjs` repite la lista porque las cabeceras se declaran en el build y no pueden
    // importar de `src`. Si se separan, o se mide una ruta del panel o se deja de medir una de
    // marketing — y lo segundo no se nota hasta mirar la campaña y ver el embudo cortado.
    const config = leer("next.config.mjs");
    const m = config.match(/const RUTAS_DE_MARKETING_HEADERS = \[([^\]]*)\]/);
    expect(m, "no se encontró RUTAS_DE_MARKETING_HEADERS en next.config.mjs").toBeTruthy();
    const enConfig = m![1]!.split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
    expect(enConfig).toEqual([...RUTAS_DE_MARKETING]);
  });

  it("el panel, el mini-sitio del cliente y el super admin NO están", () => {
    for (const ruta of ["/inicio", "/cobros", "/conversaciones", "/canales", "/n/clinica-x", "/admin", "/admin/asistente", "/settings"]) {
      expect(esRutaDeMarketing(ruta), ruta).toBe(false);
    }
  });

  it("y una ruta nueva nace SIN medición (lista blanca, no lista negra)", () => {
    expect(esRutaDeMarketing("/lo-que-venga")).toBe(false);
  });

  it("el rubro de `content_category` sale de la ruta, y solo en las de rubro", () => {
    expect(rubroDeRuta("/barberias")).toBe("barberia");
    expect(rubroDeRuta("/dental/")).toBe("dental");
    // La portada, el generador, el registro y los precios no tienen rubro: un
    // `content_category` inventado ensucia el reporte por rubro para siempre.
    for (const r of ["/", "/crear", "/registro", "/precios"]) expect(rubroDeRuta(r), r).toBeNull();
  });

  it("toda ruta con rubro está en la lista blanca", () => {
    // Una página de rubro fuera de la lista no mide nada: ni `PageView` ni `ViewContent`.
    for (const r of Object.keys({ "/barberias": 1, "/dental": 1, "/estetica": 1, "/kinesiologia": 1 })) {
      expect(esRutaDeMarketing(r), r).toBe(true);
    }
  });
});

describe("cargar el Pixel", () => {
  it("inyecta el script una sola vez e inicializa una sola vez", () => {
    // Un `init` repetido hace que Meta cuente dos veces cada `PageView`.
    const { scripts, llamadas } = montarVentana();
    cargarPixel("123");
    espiarFbq(llamadas);
    cargarPixel("123");
    cargarPixel("123");
    expect(scripts).toHaveLength(1);
    expect(scripts[0]!.src).toContain("connect.facebook.net");
    expect(llamadas.filter((a) => a[0] === "init")).toHaveLength(0);
  });

  it("sin id no hace nada", () => {
    const { scripts } = montarVentana();
    cargarPixel("");
    expect(scripts).toHaveLength(0);
    expect(pixelListo()).toBe(false);
  });

  it("si cambia el id, vuelve a inicializar", () => {
    // Pasa cuando el dueño cambia de conjunto de datos en el panel sin recargar.
    const { llamadas } = montarVentana();
    cargarPixel("123");
    espiarFbq(llamadas);
    cargarPixel("456");
    expect(llamadas.filter((a) => a[0] === "init" && a[1] === "456")).toHaveLength(1);
  });
});

describe("medir", () => {
  it("manda el `event_id` como `eventID`, que es el nombre que Meta espera", () => {
    // Con cualquier otro nombre el campo se ignora en silencio y la deduplicación no ocurre.
    const { llamadas } = montarVentana();
    cargarPixel("123");
    espiarFbq(llamadas);
    medir("Lead", { params: { content_category: "barberia" }, eventId: "uuid-1" });
    const track = llamadas.find((a) => a[0] === "track")!;
    expect(track[1]).toBe("Lead");
    expect(track[2]).toEqual({ content_category: "barberia" });
    expect(track[3]).toEqual({ eventID: "uuid-1" });
  });

  it("sin Pixel cargado no revienta", () => {
    montarVentana();
    expect(() => medir("PageView")).not.toThrow();
  });

  it("los eventos del navegador son los cinco de la etapa", () => {
    expect([...EVENTOS_DEL_NAVEGADOR]).toEqual(["PageView", "ViewContent", "Lead", "CompleteRegistration", "InitiateCheckout"]);
  });
});

describe("el `event_id`", () => {
  it("es distinto en cada evento", () => {
    // Repetido, Meta descarta el segundo evento como duplicado del primero.
    const ids = new Set(Array.from({ length: 200 }, () => nuevoEventId()));
    expect(ids.size).toBe(200);
  });

  it("funciona sin `crypto.randomUUID` (http y navegadores viejos)", () => {
    // `randomUUID` no existe en contextos no seguros ni en navegadores viejos, y la mitad del
    // tráfico de los anuncios llega desde el navegador interno de Instagram. Sin respaldo, el
    // hito se quedaría sin `event_id` y la conversión se contaría dos veces.
    // `globalThis.crypto` es solo lectura en Node, así que se sustituye el descriptor.
    const real = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true, writable: true });
    try {
      expect(nuevoEventId()).toMatch(/^cv-/);
      expect(nuevoEventId()).not.toBe(nuevoEventId());
    } finally {
      if (real) Object.defineProperty(globalThis, "crypto", real);
    }
  });
});

describe("la compuerta del consentimiento no se puede saltar", () => {
  const pixelSrc = sinComentarios(leer("src/components/MarketingPixel.tsx"));

  it("el componente consulta la lista blanca Y el consentimiento", () => {
    expect(pixelSrc).toContain("esRutaDeMarketing");
    expect(pixelSrc).toContain("puedeMedir()");
  });

  it("no carga el Pixel sin las dos cosas", () => {
    expect(pixelSrc).toMatch(/if \(!enRuta \|\| !consentido \|\| !pixelId\) return;\s*\n?\s*cargarPixel/);
  });

  it("el Pixel ID sale del API, no de una variable de build", () => {
    // Un `NEXT_PUBLIC_` obliga a desplegar para cambiar de conjunto de datos o para apagar la
    // medición, y eso tiene que poder hacerlo el dueño desde el panel.
    expect(pixelSrc).toContain("/public/marketing-config");
    expect(pixelSrc).not.toContain("NEXT_PUBLIC_PIXEL");
    expect(pixelSrc).not.toContain("NEXT_PUBLIC_META_PIXEL_ID");
  });

  it("y respeta el interruptor del panel, no solo la existencia del id", () => {
    // Si el navegador siguiera midiendo con el interruptor apagado, en Events Manager se vería
    // media medición: eventos del navegador sin su par del servidor.
    expect(pixelSrc).toMatch(/j\.enabled/);
  });
});

describe("el hito de una página manda el MISMO id a los dos lados", () => {
  const medicionSrc = sinComentarios(leer("src/lib/medicion-pagina.ts"));

  it("devuelve el `eventId` para que el cuerpo de la petición lo lleve", () => {
    expect(medicionSrc).toContain("return { eventId");
  });

  it("y las tres páginas del embudo lo mandan al API", () => {
    // Si una lo dispara en el navegador y no lo manda, ese hito se cuenta dos veces.
    for (const [archivo, evento] of [
      ["src/app/crear/page.tsx", "Lead"],
      ["src/app/registro/page.tsx", "CompleteRegistration"],
      ["src/app/precios/comprar-plan.tsx", "InitiateCheckout"],
    ] as const) {
      const src = sinComentarios(leer(archivo));
      expect(src, archivo).toContain(`medirHito("${evento}"`);
      expect(src, archivo).toContain("eventId: medicion.eventId");
    }
  });
});
