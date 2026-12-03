import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { etiquetaDeAviso } from "./avisos-etiquetas";

describe("el nombre de cada aviso en Ajustes → Notificaciones", () => {
  it("el caso del defecto: no se lee la plantilla «{contactName}»", () => {
    const e = { key: "message.received_human", title: "Nuevo mensaje de {contactName}" };
    expect(etiquetaDeAviso(e)).toBe("Mensajes nuevos en chats que atiendes tú");
  });

  it("un evento NUEVO con plantilla: se borran las llaves y la preposición colgando", () => {
    expect(etiquetaDeAviso({ key: "x.nuevo", title: "Pago recibido de {contactName}" })).toBe("Pago recibido");
    expect(etiquetaDeAviso({ key: "x.nuevo", title: "{contactName} confirmó" })).toBe("confirmó");
  });

  it("un título normal pasa tal cual", () => {
    expect(etiquetaDeAviso({ key: "appointment.cancelled", title: "Cita cancelada" })).toBe("Cita cancelada");
  });

  it("NINGÚN evento del catálogo real sale con llaves ni con «lead»", () => {
    // Se lee el catálogo de verdad: si alguien agrega un evento con plantilla en el título, este
    // test lo ve sin que haya que acordarse de venir a escribirlo acá.
    const src = readFileSync(join(__dirname, "..", "..", "..", "..", "packages", "notifications", "src", "catalog.ts"), "utf8");
    const eventos = [...src.matchAll(/key:\s*"([^"]+)",\s*title:\s*"([^"]+)"/g)].map((m) => ({ key: m[1]!, title: m[2]! }));
    expect(eventos.length, "no se pudo leer el catálogo").toBeGreaterThan(8);
    expect(eventos.some((e) => e.title.includes("{")), "el catálogo ya no tiene plantillas: el test no probaría nada").toBe(true);
    for (const e of eventos) {
      const etiqueta = etiquetaDeAviso(e);
      expect(etiqueta, e.key).not.toMatch(/[{}]/);
      expect(etiqueta, e.key).not.toMatch(/\blead\b/i);
      expect(etiqueta.length, e.key).toBeGreaterThan(3);
    }
  });

  it("la pantalla usa la etiqueta, no el título crudo", () => {
    const src = readFileSync(join(__dirname, "..", "components", "NotificationsSettings.tsx"), "utf8");
    expect(src).toContain("etiquetaDeAviso(e)");
    expect(src).not.toMatch(/\{e\.title\}/);
  });
});
