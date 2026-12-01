import { describe, expect, it } from "vitest";
import { avisoDeNavegadorInterno, navegadorInterno, nombreDelNavegador } from "./navegador-interno";

/**
 * M3.5 — DETECTAR EL NAVEGADOR INTERNO DE LAS REDES.
 *
 * Casi todo el tráfico de los anuncios llega DENTRO de la app de Instagram o de Facebook. Ahí la
 * ventana emergente de Meta —la única forma de conectar WhatsApp— no funciona, y lo que la
 * persona ve es un botón que no hace nada. Es el último paso del embudo y el más caro de perder:
 * ya se registró, ya armó su bot, ya entendió el producto.
 *
 * Los user agents de esta prueba son REALES (capturados de las apps), no inventados: es lo único
 * que hace la detección confiable. Y el orden importa — el UA de Instagram también trae `FBAV`.
 */

const UA = {
  // iPhone, app de Instagram.
  instagramIOS:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 334.0.3.28.104 (iPhone14,3; iOS 17_5; es_CL; es-CL; scale=3.00; 1284x2778; 600000000) NW/3",
  // Android, app de Instagram.
  instagramAndroid:
    "Mozilla/5.0 (Linux; Android 14; SM-S911B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.6367.179 Mobile Safari/537.36 Instagram 334.0.0.27.100 Android (34/14; 450dpi; 1080x2176; samsung; SM-S911B; dm3q; qcom; es_CL; 580000000)",
  // Android, app de Facebook.
  facebookAndroid:
    "Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A.230805.001; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 [FBAN/FB4A;FBAV/430.0.0.33.108;FBBV/499251702;FBDM/{density=2.625,width=1080,height=2142};FBLC/es_CL;FBRV/0;]",
  // iPhone, app de Facebook.
  facebookIOS:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBDV/iPhone14,3;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBID/phone;FBLC/es_CL;FBOP/5]",
  tiktok:
    "Mozilla/5.0 (Linux; Android 13; 2201117TY Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/107.0.0.0 Mobile Safari/537.36 BytedanceWebview/d8a21c6 trill_310504 JsSdk/1.0 NetType/WIFI",
  // Navegadores de verdad.
  safariIOS:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  chromeAndroid:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
  chromeEscritorio:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
};

describe("qué app es", () => {
  it("Instagram, en iPhone y en Android", () => {
    expect(navegadorInterno(UA.instagramIOS)).toBe("instagram");
    expect(navegadorInterno(UA.instagramAndroid)).toBe("instagram");
  });

  it("Instagram GANA sobre Facebook: su user agent trae los dos", () => {
    // El UA de Instagram en Android trae `wv` y, en algunas versiones, `FBAV`. Mirando Facebook
    // primero se le diría «Facebook» a alguien que está en Instagram, y el aviso no calzaría con
    // lo que tiene en la mano.
    expect(navegadorInterno(`${UA.instagramAndroid} FBAV/1.0`)).toBe("instagram");
  });

  it("Facebook, en iPhone y en Android", () => {
    expect(navegadorInterno(UA.facebookAndroid)).toBe("facebook");
    expect(navegadorInterno(UA.facebookIOS)).toBe("facebook");
  });

  it("TikTok", () => {
    expect(navegadorInterno(UA.tiktok)).toBe("tiktok");
  });

  it("y un navegador DE VERDAD no se marca", () => {
    // Un falso positivo le muestra un aviso de más a quien no lo necesita; molesta pero no
    // rompe nada. Marcar Chrome o Safari sí sería un problema: todos verían el aviso.
    expect(navegadorInterno(UA.safariIOS)).toBeNull();
    expect(navegadorInterno(UA.chromeAndroid)).toBeNull();
    expect(navegadorInterno(UA.chromeEscritorio)).toBeNull();
  });

  it("un WebView genérico de Android se marca como «otro»", () => {
    // No es Chrome: la ventana emergente tampoco funciona ahí.
    expect(navegadorInterno("Mozilla/5.0 (Linux; Android 13; X Build/Y; wv) AppleWebKit/537.36 Chrome/116.0.0.0 Mobile Safari/537.36")).toBe("otro");
  });

  it("y sin user agent no inventa nada", () => {
    expect(navegadorInterno(null)).toBeNull();
    expect(navegadorInterno("")).toBeNull();
    expect(navegadorInterno(undefined)).toBeNull();
  });
});

describe("el aviso", () => {
  it("nombra la app que la persona tiene en la mano", () => {
    const a = avisoDeNavegadorInterno("instagram", UA.instagramIOS)!;
    expect(a.titulo).toContain("Instagram");
    expect(a.detalle).toContain("Instagram");
  });

  it("y el navegador que le corresponde a SU sistema", () => {
    // A alguien en un iPhone no se le dice «ábrelo en Chrome»: lo que tiene es Safari.
    expect(avisoDeNavegadorInterno("instagram", UA.instagramIOS)!.detalle).toContain("Safari");
    expect(avisoDeNavegadorInterno("instagram", UA.instagramAndroid)!.detalle).toContain("Chrome");
  });

  it("dice qué hacer, no solo qué pasa", () => {
    // «No se puede conectar desde acá» sin salida deja a la persona igual de trabada.
    const a = avisoDeNavegadorInterno("facebook", UA.facebookAndroid)!;
    expect(a.detalle).toMatch(/copia el enlace/i);
    expect(a.detalle).toMatch(/correo|WhatsApp/i);
  });

  it("en un navegador de verdad no hay aviso", () => {
    expect(avisoDeNavegadorInterno(null, UA.safariIOS)).toBeNull();
  });

  it("y el nombre nunca queda vacío en el texto", () => {
    // Un título que diga «Conectar WhatsApp no funciona dentro de » parece un error del sistema.
    for (const cual of ["instagram", "facebook", "tiktok", "otro"] as const) {
      expect(nombreDelNavegador(cual).length, cual).toBeGreaterThan(2);
      expect(avisoDeNavegadorInterno(cual, UA.chromeAndroid)!.titulo, cual).not.toMatch(/dentro de\s*$/);
    }
  });
});
