import { describe, expect, it } from "vitest";
import {
  COOKIE_ATRIBUCION,
  DIAS_ATRIBUCION,
  atribucionParaElApi,
  fbcDesdeFbclid,
  mezclarAtribucion,
  parsearAtribucion,
  serializarAtribucion,
  toqueDesdeEntrada,
} from "./atribucion";

/**
 * DE DÓNDE VINO ESTA PERSONA (M1).
 *
 * Sin atribución, un registro es un registro y nada más: no se sabe de qué anuncio salió, así que
 * no se puede saber qué campaña funciona ni cuánto cuesta un cliente por rubro. Y es información
 * que se pierde **para siempre en el primer clic**: cuando la persona vuelve mañana, el `fbclid`
 * ya no está en la URL.
 *
 * Las tres formas de perderla, que son las que esta prueba cuida:
 *
 *  1. **Armar mal el `fbc`.** Meta lo descarta en silencio: el evento llega, la calidad de
 *     coincidencia baja y no hay ningún error que lo explique.
 *  2. **Sobrescribir el primer toque.** Es el anuncio que trajo a la persona y es lo que hay que
 *     acreditar; si se pierde, la campaña que funcionó no se lleva el crédito.
 *  3. **Borrarla con una recarga de página.** Si un toque sin señal de anuncio pisara el anterior,
 *     bastaría con que la persona recargue para que la venta quede sin origen.
 */

const AHORA = 1_764_547_200_000; // 2025-12-01T00:00:00Z

describe("el `fbc` con el formato que Meta exige", () => {
  it("es `fb.1.<ms>.<fbclid>`", () => {
    expect(fbcDesdeFbclid("abc123", AHORA)).toBe("fb.1.1764547200000.abc123");
  });

  it("el subdominio va fijo en 1", () => {
    // Es el «subdomain index» y para un dominio como `conversia.cl` es 1. Con otro valor Meta
    // descarta el identificador sin decir nada.
    expect(fbcDesdeFbclid("x", AHORA).split(".")[1]).toBe("1");
  });
});

describe("el toque que se lee al aterrizar", () => {
  const entrada = {
    search: "?utm_source=ig&utm_campaign=barberias&fbclid=CLICK123&ref=botx",
    pathname: "/precios",
    referrer: "https://www.instagram.com/alguna/ruta/privada",
    fbp: "fb.1.123.456",
    ahoraMs: AHORA,
  };

  it("captura UTM, fbclid, fbp y ref", () => {
    const t = toqueDesdeEntrada(entrada);
    expect(t.utm).toEqual({ utm_source: "ig", utm_campaign: "barberias" });
    expect(t.fbc).toBe("fb.1.1764547200000.CLICK123");
    expect(t.fbp).toBe("fb.1.123.456");
    expect(t.ref).toBe("botx");
    expect(t.entrada).toBe("/precios");
  });

  it("del referente guarda solo el ORIGEN, nunca la ruta", () => {
    // La ruta de donde venía puede ser información de esa persona.
    expect(toqueDesdeEntrada(entrada).referrer).toBe("https://www.instagram.com");
  });

  it("un referente roto no rompe nada", () => {
    expect(toqueDesdeEntrada({ ...entrada, referrer: "no-es-una-url" }).referrer).toBeUndefined();
    expect(toqueDesdeEntrada({ ...entrada, referrer: "" }).referrer).toBeUndefined();
  });

  it("solo guarda las UTM conocidas: lo demás no entra", () => {
    // Una lista abierta deja que cualquiera meta lo que quiera en nuestra cookie y en la base.
    const t = toqueDesdeEntrada({ ...entrada, search: "?utm_source=ig&utm_inventada=x&password=secreta" });
    expect(Object.keys(t.utm ?? {})).toEqual(["utm_source"]);
  });

  it("recorta los valores largos", () => {
    const largo = "a".repeat(5000);
    const t = toqueDesdeEntrada({ ...entrada, search: `?utm_source=${largo}` });
    expect((t.utm?.utm_source ?? "").length).toBeLessThanOrEqual(300);
  });

  it("sin nada en la URL, el toque igual dice dónde entró y cuándo", () => {
    const t = toqueDesdeEntrada({ search: "", pathname: "/", referrer: "", ahoraMs: AHORA });
    expect(t.entrada).toBe("/");
    expect(t.at).toBe("2025-12-01T00:00:00.000Z");
    expect(t.utm).toBeUndefined();
    expect(t.fbc).toBeUndefined();
  });
});

describe("primer toque y último toque", () => {
  const conAnuncio = toqueDesdeEntrada({ search: "?fbclid=UNO", pathname: "/", referrer: "", ahoraMs: AHORA });
  const otroAnuncio = toqueDesdeEntrada({ search: "?fbclid=DOS", pathname: "/precios", referrer: "", ahoraMs: AHORA + 86_400_000 });
  const sinAnuncio = toqueDesdeEntrada({ search: "", pathname: "/", referrer: "", ahoraMs: AHORA + 3600_000 });

  it("la primera visita queda como primero Y como último", () => {
    const a = mezclarAtribucion(null, conAnuncio);
    expect(a.primero).toEqual(conAnuncio);
    expect(a.ultimo).toEqual(conAnuncio);
  });

  it("el PRIMERO no se sobrescribe nunca", () => {
    // Es el anuncio que la trajo: si se pierde, la campaña que funcionó no se lleva el crédito.
    const a = mezclarAtribucion(mezclarAtribucion(null, conAnuncio), otroAnuncio);
    expect(a.primero?.fbc).toBe(conAnuncio.fbc);
    expect(a.ultimo?.fbc).toBe(otroAnuncio.fbc);
  });

  it("una visita SIN anuncio no borra de dónde vino", () => {
    // Si la pisara, bastaría con recargar la página para que la venta quede sin origen.
    const a = mezclarAtribucion(mezclarAtribucion(null, conAnuncio), sinAnuncio);
    expect(a.primero?.fbc).toBe(conAnuncio.fbc);
    expect(a.ultimo?.fbc).toBe(conAnuncio.fbc);
  });

  it("…pero sí refresca el `fbp`, que lo acaba de poner el Pixel", () => {
    const previa = mezclarAtribucion(null, conAnuncio);
    const conFbp = { ...sinAnuncio, fbp: "fb.1.999.999" };
    const a = mezclarAtribucion(previa, conFbp);
    expect(a.ultimo?.fbp).toBe("fb.1.999.999");
    expect(a.ultimo?.fbc).toBe(conAnuncio.fbc);
  });

  it("un `ref` del bot vendedor también cuenta como señal", () => {
    const conRef = toqueDesdeEntrada({ search: "?ref=botx", pathname: "/precios", referrer: "", ahoraMs: AHORA + 100 });
    const a = mezclarAtribucion(mezclarAtribucion(null, conAnuncio), conRef);
    expect(a.ultimo?.ref).toBe("botx");
  });
});

describe("la cookie", () => {
  it("90 días, el mismo horizonte que declara la política de privacidad", () => {
    expect(DIAS_ATRIBUCION).toBe(90);
    expect(COOKIE_ATRIBUCION).toBe("cv_attr");
  });

  it("va y vuelve sin perder nada", () => {
    const a = mezclarAtribucion(null, toqueDesdeEntrada({ search: "?fbclid=X&utm_source=ig", pathname: "/", referrer: "", ahoraMs: AHORA }));
    expect(parsearAtribucion(serializarAtribucion(a))).toEqual(a);
  });

  it("se acota: una cookie gigante el navegador la descarta ENTERA", () => {
    const grande = mezclarAtribucion(null, toqueDesdeEntrada({ search: `?utm_campaign=${"x".repeat(5000)}`, pathname: "/", referrer: "", ahoraMs: AHORA }));
    expect(serializarAtribucion(grande).length).toBeLessThanOrEqual(3500);
  });

  it("una cookie corrupta no rompe la página", () => {
    expect(parsearAtribucion("no-es-json")).toBeNull();
    expect(parsearAtribucion("")).toBeNull();
    expect(parsearAtribucion(null)).toBeNull();
    expect(parsearAtribucion("%7B")).toBeNull();
  });
});

describe("lo que se le manda al API", () => {
  it("sube `fbc`, `fbp` y `ref` al primer nivel", () => {
    // Son los que van al `user_data` del evento: el servidor no tiene por qué conocer la forma
    // interna de los toques para armarlo.
    const a = mezclarAtribucion(null, toqueDesdeEntrada({ search: "?fbclid=X&ref=botx", pathname: "/", referrer: "", fbp: "fb.1.1.1", ahoraMs: AHORA }));
    const p = atribucionParaElApi(a)!;
    expect(p.fbc).toBe("fb.1.1764547200000.X");
    expect(p.fbp).toBe("fb.1.1.1");
    expect(p.ref).toBe("botx");
    expect(p.firstTouch).toBeTruthy();
    expect(p.lastTouch).toBeTruthy();
  });

  it("el `fbc` del ÚLTIMO toque gana para el evento", () => {
    // El evento se atribuye al clic más reciente; el primero queda guardado igual para saber
    // quién la trajo.
    const primera = mezclarAtribucion(null, toqueDesdeEntrada({ search: "?fbclid=UNO", pathname: "/", referrer: "", ahoraMs: AHORA }));
    const a = mezclarAtribucion(primera, toqueDesdeEntrada({ search: "?fbclid=DOS", pathname: "/", referrer: "", ahoraMs: AHORA + 1000 }));
    expect(atribucionParaElApi(a)!.fbc).toBe("fb.1.1764547201000.DOS");
  });

  it("sin atribución no manda un objeto vacío", () => {
    // Un `attribution: {}` en la base parece que la venta vino de una campaña.
    expect(atribucionParaElApi(null)).toBeUndefined();
    expect(atribucionParaElApi({})).toBeUndefined();
  });
});
