import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { construirEventoDelEmbudo } from "@conversia/types";
import { createHash } from "node:crypto";

/**
 * M3.4 — EL RUBRO VIAJA POR TODO EL EMBUDO.
 *
 * Anuncio → `/crear` → registro → plantilla del rubro → Convi → evento a Meta
 * (`content_category`). Son cinco traspasos y **el fallo es siempre silencioso**: el rubro se
 * pierde en uno de ellos, la cuenta queda con la plantilla genérica y la campaña no puede decir
 * qué rubro convierte — que es la única decisión que la pauta toma todos los días.
 *
 * Nadie lo nota mirando la pantalla: la cuenta funciona, el bot contesta, los eventos llegan.
 * Solo se ve semanas después, al abrir el informe por rubro y encontrarlo vacío.
 *
 * Por eso esta prueba recorre los traspasos uno por uno, en vez de confiar en que «se pasa».
 */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (p: string) => readFileSync(join(RAIZ, p), "utf8").replace(/\r\n/g, "\n");
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

describe("1. del anuncio al borrador: `/crear` guarda el rubro", () => {
  const publico = sinComentarios(leer("apps/api/src/public/public.controller.ts"));

  it("el borrador se crea CON el rubro elegido", () => {
    expect(publico).toMatch(/vertical: config\.vertical/);
  });

  it("y el `Lead` que se manda a Meta lo lleva", () => {
    // Sin esto, el lead llega sin rubro y los conjuntos de anuncios por rubro quedan ciegos.
    expect(publico).toMatch(/informarHitoSinCuenta\(this\.queues, "lead", \{[\s\S]{0,400}vertical: config\.vertical/);
  });
});

describe("2. del borrador al registro: el rubro del draft manda si no vino en el cuerpo", () => {
  const auth = sinComentarios(leer("apps/api/src/auth/auth.service.ts"));

  it("`effectiveVertical` toma el del cuerpo o, si no, el del borrador", () => {
    // Quien entra por una página de rubro y arma su bot ahí NO vuelve a elegir rubro en el
    // registro: si el draft no manda, esa persona termina con la plantilla genérica.
    expect(auth).toMatch(/const effectiveVertical = input\.vertical \?\? \(draftValid \? draft!\.vertical : undefined\)/);
  });
});

describe("3. del registro a la plantilla: se instala el paquete del rubro", () => {
  const auth = sinComentarios(leer("apps/api/src/auth/auth.service.ts"));

  it("se instala con el rubro efectivo, no con el del cuerpo", () => {
    expect(auth).toMatch(/this\.vertical\.install\(result\.org\.id, effectiveVertical/);
  });

  it("y si la instalación falla, el registro NO se cae", () => {
    // Un paquete vertical que no existe no puede impedir que alguien cree su cuenta.
    expect(auth).toMatch(/No se pudo instalar el paquete vertical/);
  });
});

describe("4. del registro a Meta: el evento lleva el rubro", () => {
  const auth = sinComentarios(leer("apps/api/src/auth/auth.service.ts"));

  it("el hito `registro` viaja con el rubro efectivo", () => {
    expect(auth).toMatch(/informarHitoCapiApi\(this\.prisma, this\.queues, result\.org\.id, "registro"[\s\S]{0,400}vertical: effectiveVertical/);
  });
});

describe("5. el rubro llega a Meta como `content_category`", () => {
  it("es el campo que permite leer el costo por rubro", () => {
    // Con otro nombre, Meta lo ignora en silencio y el informe por rubro queda vacío.
    const e = construirEventoDelEmbudo({
      eventName: "CompleteRegistration",
      eventId: "x",
      occurredAt: new Date("2026-12-01T00:00:00Z"),
      identidad: {},
      contexto: { vertical: "barberia" },
      sha256,
    });
    expect((e.custom_data as Record<string, unknown>).content_category).toBe("barberia");
  });

  it("y sin rubro NO manda el campo vacío", () => {
    // Un `content_category: ""` ensucia el informe con una fila sin nombre que parece un rubro.
    const e = construirEventoDelEmbudo({
      eventName: "CompleteRegistration",
      eventId: "x",
      occurredAt: new Date("2026-12-01T00:00:00Z"),
      identidad: {},
      contexto: { vertical: null },
      sha256,
    });
    expect(e.custom_data as Record<string, unknown>).not.toHaveProperty("content_category");
  });
});

describe("6. el rubro del navegador: la página de rubro manda `ViewContent`", () => {
  const pixel = sinComentarios(leer("apps/conversia-web/src/lib/pixel.ts"));

  it("cada ruta de rubro tiene su código de rubro", () => {
    for (const [ruta, rubro] of [
      ["/barberias", "barberia"],
      ["/dental", "dental"],
      ["/estetica", "estetica"],
      ["/kinesiologia", "kinesiologia"],
    ] as const) {
      expect(pixel, ruta).toContain(`"${ruta}": "${rubro}"`);
    }
  });

  it("y los códigos son los del catálogo de rubros, no inventados", () => {
    // Si no coinciden, el informe de Meta tiene un rubro y la cuenta otro, y no se pueden cruzar.
    const industrias = leer("packages/config/src/industries.ts");
    for (const rubro of ["barberia", "dental", "estetica", "kinesiologia"]) {
      expect(industrias, rubro).toContain(`"${rubro}"`);
    }
  });
});
