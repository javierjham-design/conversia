import { describe, expect, it } from "vitest";
import { avisoDeDesconexion } from "./redes";

describe("aviso al desconectar una red (prelanzamiento, 12-dic-2026)", () => {
  it("dice qué se desconectó y qué hacer si siguen llegando mensajes", () => {
    expect(avisoDeDesconexion("Instagram")).toBe("Instagram desconectado. Si vuelven a llegar mensajes, reconéctalo desde aquí.");
    expect(avisoDeDesconexion("Messenger")).toBe("Messenger desconectado. Si vuelven a llegar mensajes, reconéctalo desde aquí.");
  });
});
