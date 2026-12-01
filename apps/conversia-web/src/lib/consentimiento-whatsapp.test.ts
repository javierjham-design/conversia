import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TEXTO_CONSENTIMIENTO_WHATSAPP } from "./consentimiento-whatsapp";

/**
 * M3.3 — LA PANTALLA Y EL SERVIDOR TIENEN QUE DECIR LO MISMO.
 *
 * El servidor guarda su propia copia del texto junto con la fecha en que se aceptó. Lo que vale
 * ante un reclamo es **lo que la persona vio**: si la pantalla dijera una cosa y el servidor
 * guardara otra, ese registro no probaría nada — y sería peor que no tenerlo, porque parece que
 * sí.
 *
 * La copia existe porque `conversia-web` se despliega aparte y no comparte paquetes con el API.
 * Esta prueba es lo que la hace segura.
 */

const RAIZ = join(__dirname, "..", "..", "..", "..");

describe("el texto del consentimiento de WhatsApp", () => {
  it("es IDÉNTICO al que guarda el servidor", () => {
    const fuente = readFileSync(join(RAIZ, "packages", "types", "src", "telefono-registro.ts"), "utf8");
    const m = fuente.match(/export const TEXTO_CONSENTIMIENTO_WHATSAPP =\s*\n?\s*"([^"]+)"/);
    expect(m, "no encontré el texto en packages/types/src/telefono-registro.ts").toBeTruthy();
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toBe(m![1]);
  });

  it("dice quién contacta, por dónde y para qué", () => {
    // Un consentimiento que no dice el para qué no vale: la persona no sabe a qué accedió.
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toContain("Conversia");
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toContain("WhatsApp");
    expect(TEXTO_CONSENTIMIENTO_WHATSAPP).toMatch(/activar mi asistente/i);
  });

  it("y el formulario lo muestra tal cual, sin redactarlo aparte", () => {
    const form = readFileSync(join(RAIZ, "apps", "conversia-web", "src", "app", "registro", "page.tsx"), "utf8");
    expect(form).toContain("TEXTO_CONSENTIMIENTO_WHATSAPP");
    // Y la casilla NO nace marcada: esto es un permiso para contactar a alguien, y darlo por
    // hecho es dar por hecho un consentimiento que la persona no dio.
    expect(form).toMatch(/useState\(false\)[\s\S]{0,80}whatsappConsent|whatsappConsent[^;]*useState\(false\)/);
  });
});
