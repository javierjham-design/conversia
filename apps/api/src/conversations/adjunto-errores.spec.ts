import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ERRORES_ADJUNTO, mensajeDeRechazoDeMeta } from "./adjunto-errores";

/** Un adjunto que no sale dice qué pasó y qué hacer, sin el error crudo de Meta (dic-2026). */
describe("mensajes del adjunto de la bandeja", () => {
  it("token vencido o revocado → reconectar", () => {
    expect(mensajeDeRechazoDeMeta({ code: 190, type: "OAuthException", message: "Error validating access token: Session has expired" })).toMatch(/Reconéctala desde Canales/);
    expect(mensajeDeRechazoDeMeta({ code: 102 })).toMatch(/Reconéctala desde Canales/);
  });

  it.each([[{ code: 100, type: "OAuthException", message: "(#100) Param file must be a file with one of the following types" }], [{ code: 131053 }], [undefined], [null], ["texto"], [413]])(
    "cualquier otro rechazo (%j) es del archivo, en español y sin el texto de Meta",
    (error) => {
      const m = mensajeDeRechazoDeMeta(error);
      expect(m).toBe("WhatsApp no aceptó el archivo. Prueba con un JPG, PNG, WebP o PDF de menos de 5 MB.");
      expect(m).not.toMatch(/Param|OAuth|#\d+/);
    },
  );

  it("cada frase dice qué hacer", () => {
    for (const m of Object.values(ERRORES_ADJUNTO)) expect(m).toMatch(/Vuelve|máximo|usa|Revisa|Reconéctala/);
  });

  it("el controlador ya no arma el mensaje con el error de Meta", () => {
    const fuente = readFileSync(join(__dirname, "conversations.controller.ts"), "utf8");
    const envio = fuente.slice(fuente.indexOf('@Post(":id/attachments")'), fuente.indexOf("Subir el binario a Meta") + 2000);
    expect(envio).not.toMatch(/BadRequestException\(`[^`]*\$\{[^}]*uploaded/);
    expect(envio).toContain("mensajeDeRechazoDeMeta(uploaded?.error)");
    for (const viejo of ["Adjunto inválido", "El canal no tiene número de WhatsApp", "Meta rechazó el archivo"]) expect(envio).not.toContain(viejo);
  });
});
