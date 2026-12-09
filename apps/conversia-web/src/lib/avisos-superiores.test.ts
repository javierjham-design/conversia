import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { avisoQueToca, estadoDelCorreo, type EstadoCorreo } from "./avisos-superiores";

describe("un aviso arriba a la vez", () => {
  const casos: [EstadoCorreo, ReturnType<typeof avisoQueToca>][] = [
    ["cargando", null], // ni uno: si no, Face ID asoma y lo empuja el del correo
    ["sin_confirmar", "correo"], // el correo manda
    ["confirmado", "passkey"],
    ["oculto", "passkey"], // cerró el del correo por esta sesión: recién ahí, Face ID
  ];
  for (const [correo, esperado] of casos) {
    it(`correo ${correo} → ${esperado ?? "ninguno"}`, () => expect(avisoQueToca(correo)).toBe(esperado));
  }

  // Revisión prelanzamiento (7-dic): «Instala Conversia» salía junto al del correo.
  const conInstalar: [EstadoCorreo, ReturnType<typeof avisoQueToca>][] = [
    ["cargando", null],
    ["sin_confirmar", "correo"], // el correo sigue mandando: instalar espera
    ["confirmado", "instalar"], // antes que Face ID
    ["oculto", "instalar"],
  ];
  for (const [correo, esperado] of conInstalar) {
    it(`con instalar disponible, correo ${correo} → ${esperado ?? "ninguno"}`, () => expect(avisoQueToca(correo, true)).toBe(esperado));
  }

  it("lo que dice /auth/me se traduce bien", () => {
    expect(estadoDelCorreo(false, false)).toBe("sin_confirmar");
    expect(estadoDelCorreo(false, true)).toBe("oculto");
    expect(estadoDelCorreo(true, false)).toBe("confirmado");
    // La API no lo informa: no se inventa un aviso.
    expect(estadoDelCorreo(undefined, false)).toBe("confirmado");
    expect(estadoDelCorreo(null, false)).toBe("confirmado");
  });
});

describe("el AppShell no dibuja los dos avisos juntos", () => {
  const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\{?\s*\/\/.*$/gm, "");
  const shell = sinComentarios(readFileSync(join(__dirname, "..", "components", "AppShell.tsx"), "utf8"));

  it("la sugerencia de Face ID cuelga de avisoQueToca(), no se dibuja suelta", () => {
    expect(shell).toMatch(/avisoQueToca\([^)]*\) === "passkey" \? <SugerirPasskey\s*\/> : null/);
    // Y no hay una segunda copia incondicional.
    expect(shell.match(/<SugerirPasskey\s*\/>/g)).toHaveLength(1);
  });

  it("el aviso del correo se puede cerrar (y el cierre dura la sesión)", () => {
    expect(shell).toContain("ocultarCorreoEnEstaSesion()");
    expect(shell).toMatch(/aria-label="Cerrar aviso del correo"/);
  });

  it("en el menú «Más», Convi se llama Convi (el «asistente» es el bot de WhatsApp)", () => {
    expect(shell).toMatch(/<span>Convi<\/span>/);
    expect(shell).not.toMatch(/<span>Asistente<\/span>/);
  });
});
