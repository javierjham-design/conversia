import { describe, expect, it } from "vitest";
import { ofreceReconectar } from "@/components/ReporteDeCanal";

/** Instagram/Messenger caídos ofrecen «Reconectar» (prelanzamiento, 12-dic-2026). */
describe("¿la tarjeta ofrece Reconectar?", () => {
  it.each([
    ["INSTAGRAM", "error", true, true],
    ["MESSENGER", "active", false, true], // la conexión de Meta CRM cayó aunque el canal siga «active»
    ["INSTAGRAM", "active", true, false],
    ["WHATSAPP_CLOUD", "error", false, false], // WhatsApp tiene su propio camino de reautorización
  ] as const)("%s %s tokenHealthy=%s → %s", (channelType, channelStatus, tokenHealthy, esperado) => {
    expect(ofreceReconectar({ channelType, channelStatus, tokenHealthy })).toBe(esperado);
  });
});
