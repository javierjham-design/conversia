import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express, { json } from "express";
import type { Server } from "node:http";
import { LIMITE_GENERAL, montarCuerposConArchivos } from "../src/common/body-limits";

/**
 * ADJUNTOS DE 1,5 A 5 MB EN LA BANDEJA (recorrido QA, 12-dic-2026).
 *
 * La bandeja deja elegir archivos de hasta 5 MB y los manda en base64 dentro del JSON, pero el
 * tope global del cuerpo es 2 MB: todo adjunto de entre 1,5 y 5 MB volvía con «Error 413». Acá se
 * monta el MISMO orden de parsers que `main.ts` (rutas con archivos primero, global después) y se
 * le pegan requests reales.
 */
let server: Server;
let base = "";

beforeAll(async () => {
  const app = express();
  montarCuerposConArchivos(app);
  app.use(json({ limit: LIMITE_GENERAL }));
  app.post("/conversations/:id/attachments", (req, res) => res.status(201).json({ bytes: Buffer.from(req.body.dataBase64, "base64").length }));
  app.post("/conversations/:id/messages", (req, res) => res.status(201).json({ largo: String(req.body.text ?? "").length }));
  app.post("/assistant/message", (_req, res) => res.status(201).json({ ok: true }));
  app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(err.status ?? 500).json({ status: err.status }));
  await new Promise<void>((r) => {
    server = app.listen(0, "127.0.0.1", () => r());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const archivo = (mb: number) => Buffer.alloc(Math.round(mb * 1024 * 1024), 7).toString("base64");
const post = (ruta: string, cuerpo: unknown) => fetch(base + ruta, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cuerpo) });

describe("límite del cuerpo por ruta", () => {
  it("un adjunto de 4,9 MB entra a la bandeja (antes: 413)", async () => {
    const r = await post("/conversations/c1/attachments", { kind: "image", filename: "foto.jpg", mime: "image/jpeg", dataBase64: archivo(4.9) });
    expect(r.status).toBe(201);
    expect(((await r.json()) as { bytes: number }).bytes).toBe(Math.round(4.9 * 1024 * 1024));
  });

  it("uno de 5 MB justos también (el tope del archivo lo valida el controlador)", async () => {
    const r = await post("/conversations/c1/attachments", { kind: "document", filename: "lista.pdf", mime: "application/pdf", dataBase64: archivo(5), caption: "Lista de precios" });
    expect(r.status).toBe(201);
  });

  it("las demás rutas siguen con el tope general: 3 MB a /messages → 413", async () => {
    const r = await post("/conversations/c1/messages", { text: "x".repeat(3 * 1024 * 1024) });
    expect(r.status).toBe(413);
  });

  it("y un mensaje normal pasa", async () => {
    const r = await post("/conversations/c1/messages", { text: "Hola" });
    expect(r.status).toBe(201);
  });

  it("Convi conserva su excepción", async () => {
    const r = await post("/assistant/message", { message: "", adjuntos: [{ dataBase64: archivo(3) }] });
    expect(r.status).toBe(201);
  });

  it("ni siquiera la ruta de adjuntos acepta un cuerpo gigante (8 MB → 413)", async () => {
    const r = await post("/conversations/c1/attachments", { dataBase64: archivo(6) });
    expect(r.status).toBe(413);
  });
});
