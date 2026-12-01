import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TEXTO_CONSENTIMIENTO_WHATSAPP,
  VERSION_CONSENTIMIENTO_WHATSAPP,
  explicarTelefonoInvalido,
  telefonoDelRegistro,
} from "@conversia/types";

/**
 * M3.3 — EL CELULAR DEL REGISTRO.
 *
 * Dejó de ser opcional porque es el único camino para rescatar a quien crea la cuenta y se queda
 * trabado conectando WhatsApp — que, según el diagnóstico del dueño, es la mitad de la gente que
 * llega de un anuncio. También es el `ph` del evento de Meta y el número que usa soporte.
 *
 * Lo que esta prueba cuida:
 *
 *  1. **Un fijo no sirve.** `+56 2 2345 6789` pasa cualquier validación de largo y no sirve para
 *     nada de lo anterior: el rescate por WhatsApp nunca llega y el `ph` no coincide con ningún
 *     perfil. Para Chile se exige el 9 del móvil, y se dice con esas palabras.
 *  2. **Se guarda en E.164 siempre.** Guardarlo «como lo escribió la persona» obliga a normalizar
 *     en cada lectura, y basta que un sitio se olvide para que el rescate no salga.
 *  3. **Lo que la gente escribe de verdad entra.** Con espacios, con guiones, con paréntesis, con
 *     o sin el +56, con o sin el 9. Rechazar un número correcto por su formato es perder al
 *     cliente en el último campo del formulario.
 */

describe("Chile: lo que la gente escribe de verdad", () => {
  it("todas estas formas son el MISMO número", () => {
    // Si alguna se rechaza, se pierde a esa persona en el último campo del formulario.
    for (const escrito of [
      "+56912345678",
      "+56 9 1234 5678",
      "56912345678",
      "912345678",
      "9 1234 5678",
      "9-1234-5678",
      "(+56) 9 1234 5678",
      "  +56 9 1234 5678  ",
    ]) {
      expect(telefonoDelRegistro(escrito, "CL"), escrito).toEqual({ e164: "+56912345678" });
    }
  });

  it("y Chile es el país por defecto", () => {
    expect(telefonoDelRegistro("912345678")).toEqual({ e164: "+56912345678" });
  });
});

describe("un FIJO no sirve, y se dice con esas palabras", () => {
  it("rechaza los fijos chilenos", () => {
    // `+56 2 2345 6789` (Santiago) y `+56 32 123 4567` (Valparaíso) tienen el largo correcto.
    for (const fijo of ["+56223456789", "223456789", "+56321234567", "321234567"]) {
      expect(telefonoDelRegistro(fijo, "CL"), fijo).toEqual({ error: "no_es_celular" });
    }
  });

  it("el mensaje nombra WhatsApp, que es de lo que se trata", () => {
    expect(explicarTelefonoInvalido("no_es_celular")).toMatch(/celular con WhatsApp/i);
    expect(explicarTelefonoInvalido("no_es_celular")).not.toMatch(/inválido|formato/i);
  });
});

describe("lo que no es un número", () => {
  it("vacío, espacios y letras", () => {
    for (const nada of ["", "   ", null, undefined, "no tengo", "+"]) {
      expect(telefonoDelRegistro(nada as string, "CL")).toEqual({ error: "falta" });
    }
  });

  it("demasiado corto", () => {
    expect(telefonoDelRegistro("12345", "CL")).toEqual({ error: "corto" });
    expect(telefonoDelRegistro("123456", "MX")).toEqual({ error: "corto" });
  });

  it("demasiado largo: E.164 admite 15 dígitos", () => {
    expect(telefonoDelRegistro("1".repeat(16), "MX")).toEqual({ error: "largo" });
    expect(telefonoDelRegistro("9" + "1".repeat(15), "CL")).toEqual({ error: "largo" });
  });

  it("cada motivo tiene un mensaje que dice QUÉ arreglar", () => {
    // «Teléfono inválido» no le dice a nadie qué hacer.
    for (const m of ["falta", "corto", "largo", "no_es_celular"] as const) {
      const t = explicarTelefonoInvalido(m);
      expect(t.length, m).toBeGreaterThan(20);
      expect(t, m).not.toMatch(/inválido$/);
    }
  });
});

describe("otros países: no se adivina el prefijo móvil", () => {
  it("acepta cualquier número con código de país", () => {
    // No se puede saber qué prefijos son móviles en cada país, y cambian. Rechazar a un cliente
    // real por eso es peor que aceptar uno dudoso.
    expect(telefonoDelRegistro("+52 1 55 1234 5678", "MX")).toEqual({ e164: "+5215512345678" });
    expect(telefonoDelRegistro("+54 9 11 2345 6789", "AR")).toEqual({ e164: "+5491123456789" });
    expect(telefonoDelRegistro("+57 300 123 4567", "CO")).toEqual({ e164: "+573001234567" });
  });

  it("y NO les exige el 9 chileno", () => {
    // Un `+52 55…` no empieza en 9 y es un celular perfectamente válido.
    expect(telefonoDelRegistro("+525512345678", "MX")).toEqual({ e164: "+525512345678" });
  });

  it("el país llega en minúsculas o con espacios y da igual", () => {
    expect(telefonoDelRegistro("912345678", "cl")).toEqual({ e164: "+56912345678" });
  });
});

describe("el registro lo EXIGE, no solo lo valida", () => {
  // Las pruebas de arriba cubren la regla pura. Esto cubre que el registro la USE: quitar la
  // exigencia dejaba las reglas intactas y la obligatoriedad desaparecía sin que nada fallara.
  // Lo descubrí mutando: ninguna prueba se ponía roja.
  const src = readFileSync(join(__dirname, "..", "src", "auth", "auth.service.ts"), "utf8");

  it("se exige en Conversia y NO en TuBot, que está en producción sin este campo", () => {
    expect(src).toMatch(/const exigeTelefono = brand === "conversia"/);
  });

  it("se valida ANTES de crear la organización", () => {
    // Un registro que se cae a mitad deja la organización a medias y el correo ocupado: la
    // persona no puede reintentar con el mismo correo ni entrar.
    expect(src.indexOf("const exigeTelefono")).toBeLessThan(src.indexOf("tx.organization.create"));
  });

  it("y la casilla también es obligatoria", () => {
    expect(src).toMatch(/input\.whatsappConsent !== true/);
    expect(src).toMatch(/Necesitamos tu permiso para escribirte por WhatsApp/);
  });

  it("el teléfono se guarda normalizado, no como lo escribió la persona", () => {
    expect(src).toMatch(/phone: telefonoE164/);
    expect(src).toContain("telefonoDelRegistro(input.phone");
  });

  it("y el consentimiento se guarda con su TEXTO y su versión, no con un `true`", () => {
    expect(src).toContain("TEXTO_CONSENTIMIENTO_WHATSAPP");
    expect(src).toContain("VERSION_CONSENTIMIENTO_WHATSAPP");
  });
});

describe("el consentimiento de WhatsApp", () => {
  it("el texto dice QUIÉN contacta, POR DÓNDE y PARA QUÉ", () => {
    // Un consentimiento que no dice el para qué no vale: la persona no sabe a qué accedió.
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toContain("Conversia");
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toContain("WhatsApp");
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toMatch(/activar mi asistente/i);
  });

  it("y lleva versión, para saber cuál leyó cada uno", () => {
    expect(VERSION_CONSENTIMIENTO_WHATSAPP).toBeGreaterThan(0);
  });
});
