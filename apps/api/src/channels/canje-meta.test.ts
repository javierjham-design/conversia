import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CANJE_META_FALLIDO } from "./whatsapp-onboard";

/**
 * «Conectar WhatsApp» con un código que Meta no canjea (prelanzamiento, dic-2026): el cliente lee
 * qué hacer, no el `error.message` de Meta en inglés. Lo mismo al registrar Face ID / huella.
 */
describe("errores de Meta y de la librería de passkeys, sin texto crudo", () => {
  const canales = readFileSync(join(__dirname, "channels.controller.ts"), "utf8");
  const passkeys = readFileSync(join(__dirname, "..", "auth", "passkeys.service.ts"), "utf8");

  it("la frase del canje dice qué hacer", () => {
    expect(CANJE_META_FALLIDO).toMatch(/Vuelve a tocar «Conectar»/);
    expect(CANJE_META_FALLIDO).not.toMatch(/token|code|OAuth/i);
  });

  it("Embedded Signup y coexistencia usan la frase y no pegan el error de Meta", () => {
    expect(canales.match(/throw new BadRequestException\(CANJE_META_FALLIDO\)/g)).toHaveLength(2);
    expect(canales).not.toMatch(/Exception\(`[^`]*\$\{tokenJson/);
  });

  it("ninguna excepción de la API arma su mensaje con el `message` de Meta o de una librería", () => {
    expect(canales).not.toMatch(/Exception\(`[^`]*\$\{[^}]*error\?\.message/);
    expect(passkeys).not.toMatch(/Exception\(`[^`]*\$\{\(e as Error\)\.message/);
  });
});
