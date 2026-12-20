import { describe, expect, it } from "vitest";
import { ALFABETO_REF, enlacesConRef, esRefValido, LARGO_REF, nuevoRef, refVigente } from "./atribucion-ref";

// L2 (19-dic-2026) — el `ref` corto que une el pago con la conversación del bot vendedor.

describe("L2 — el ref", () => {
  it("tiene 8 caracteres del alfabeto sin confusiones (sin 0, 1, i, l, o)", () => {
    for (let i = 0; i < 500; i++) {
      const r = nuevoRef();
      expect(r).toHaveLength(LARGO_REF);
      expect(esRefValido(r)).toBe(true);
      expect(r).not.toMatch(/[01ilo]/);
    }
  });

  it("10.000 refs nuevos no chocan (el choque raro lo resuelve la llave primaria con reintento)", () => {
    const vistos = new Set(Array.from({ length: 10_000 }, () => nuevoRef()));
    expect(vistos.size).toBe(10_000);
  });

  it("descarta los bytes que sesgarían el módulo: con bytes altos igual sale un ref válido", () => {
    let llamadas = 0;
    const azar = (n: number) => {
      llamadas++;
      return Buffer.alloc(n, llamadas === 1 ? 255 : 7); // 255 cae fuera del tope (248): se descarta
    };
    const r = nuevoRef(azar);
    expect(r).toBe(ALFABETO_REF[7].repeat(LARGO_REF));
  });

  it("lo que llega del navegador se valida antes de consultar", () => {
    for (const malo of [undefined, null, 42, "", "abc", "ABCDEFGH", "abcdefg0", "abcdefghi", "abcd efg", "'; drop"]) {
      expect(esRefValido(malo)).toBe(false);
    }
  });

  it("vale 30 días desde que se creó; uno del futuro no vale", () => {
    const creado = new Date("2026-12-01T12:00:00Z");
    expect(refVigente(creado, new Date("2026-12-30T11:59:00Z"))).toBe(true);
    expect(refVigente(creado, new Date("2026-12-31T12:00:00Z"))).toBe(false);
    expect(refVigente(creado, new Date("2026-11-30T12:00:00Z"))).toBe(false);
  });
});

describe("L2 — los enlaces del bot llevan el ref", () => {
  const REF = "abcd2345";

  it("agrega el ref a /precios y /crear y conserva los utm", () => {
    const { texto, cambiados } = enlacesConRef(
      "Mira los planes: https://conversia.cl/precios?utm_source=meta&utm_campaign=conversia_c2 o arma tu bot en https://conversia.cl/crear",
      REF,
    );
    expect(cambiados).toBe(2);
    expect(texto).toContain("https://conversia.cl/precios?utm_source=meta&utm_campaign=conversia_c2&ref=abcd2345");
    expect(texto).toContain("https://conversia.cl/crear?ref=abcd2345");
  });

  it("la puntuación de la frase no entra al enlace", () => {
    expect(enlacesConRef("Entra a https://conversia.cl/precios.", REF).texto).toBe("Entra a https://conversia.cl/precios?ref=abcd2345.");
    expect(enlacesConRef("(https://conversia.cl/crear)", REF).texto).toBe("(https://conversia.cl/crear?ref=abcd2345)");
  });

  it("un ref viejo en el enlace se reemplaza por el de esta conversación", () => {
    expect(enlacesConRef("https://conversia.cl/precios?ref=zzzzzzzz", REF).texto).toBe("https://conversia.cl/precios?ref=abcd2345");
  });

  it("no toca otros enlaces ni otras páginas de Conversia", () => {
    const original = "Términos: https://conversia.cl/legal/terminos · Ayuda: https://wa.me/56900000000 · https://otro.cl/precios";
    expect(enlacesConRef(original, REF)).toEqual({ texto: original, cambiados: 0 });
  });

  it("con un ref mal formado no cambia nada", () => {
    expect(enlacesConRef("https://conversia.cl/precios", "malo")).toEqual({ texto: "https://conversia.cl/precios", cambiados: 0 });
  });

  it("www y la barra final también cuentan", () => {
    expect(enlacesConRef("https://www.conversia.cl/precios/", REF).texto).toBe("https://www.conversia.cl/precios/?ref=abcd2345");
  });
});
