import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CONVERSIONES_POR_DEFECTO } from "@conversia/agents";

/* UNA CONVERSIÓN SIN IDENTIDAD NO ES UNA CONVERSIÓN.
 *
 * El worker de CAPI arma el `user_data` del evento a partir del CONTACTO: de ahí salen el teléfono
 * y el correo hasheados y —lo que de verdad importa— el `ctwa_clid` del anuncio que trajo a esa
 * persona (#685). Y al contacto llega por el `contactId` que viene en el evento de plataforma.
 *
 * Si el emisor no lo pasa, `user_data` sale **vacío**: Meta rechaza el evento, la conversión no
 * cuenta y la campaña del cliente no aprende. Pasó con `appointment.created` emitido por la agenda
 * del propio bot (`tool-services.ts`): las tres llamadas vecinas —flujos, recordatorios— sí
 * pasaban `contactId`, y se había quedado justo la que viajaba a Meta. Era la conversión que más
 * vale para una clínica, y la que #685 activa por defecto.
 *
 * Por eso la prueba no mira un archivo: recorre los ORÍGENES que la medición activa sola y exige
 * que TODOS sus emisores manden identidad. Agregar una conversión por defecto cuyo evento no la
 * lleve rompe acá. */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8");

/** Dónde se emite cada origen. Si aparece un emisor nuevo, se agrega acá. */
const EMISORES: Record<string, string[][]> = {
  "conversation.started": [
    ["apps", "worker", "src", "inbound.ts"],
    ["apps", "worker", "src", "messaging-inbound.ts"],
  ],
  "appointment.created": [
    ["apps", "worker", "src", "tool-services.ts"],
    ["apps", "worker", "src", "clariva-webhook.ts"],
  ],
};

/** El `emitPlatformEvent(...)` de ese origen, con sus argumentos. */
function emision(fuente: string, origen: string): string | null {
  // Dos formas en el repo: el origen literal, o una variable (`mapped.publicEvent`) cuyo objeto de
  // datos se arma aparte. Para la segunda se mira el objeto que se le pasa.
  const literal = fuente.match(
    new RegExp(`emitPlatformEvent\\([^;]*?"${origen.replace(".", "\\.")}"[\\s\\S]*?\\);`),
  );
  if (literal) return literal[0];
  const porVariable = fuente.match(/const eventData = \{[\s\S]*?\};/);
  return porVariable ? porVariable[0] : null;
}

describe("cada conversión que se activa sola lleva identidad", () => {
  it("todos los orígenes por defecto están cubiertos por esta prueba", () => {
    // Sin esto, agregar una conversión por defecto y olvidarse de listar su emisor dejaría el
    // hueco sin que nada avise: la prueba pasaría recorriendo una lista incompleta.
    for (const r of CONVERSIONES_POR_DEFECTO) {
      expect(Object.keys(EMISORES), `falta listar los emisores de ${r.source}`).toContain(r.source);
    }
  });

  for (const [origen, archivos] of Object.entries(EMISORES)) {
    for (const partes of archivos) {
      const nombre = partes[partes.length - 1];
      it(`${origen} en ${nombre} manda contactId`, () => {
        const bloque = emision(leer(...partes), origen);
        expect(bloque, `no se encontró la emisión de ${origen} en ${nombre}`).toBeTruthy();
        expect(bloque!).toMatch(/contactId/);
      });
    }
  }
});

describe("y el worker lo convierte en identidad de verdad", () => {
  const capi = leer("apps", "worker", "src", "capi.ts");
  const eventos = leer("apps", "worker", "src", "platform-events.ts");

  it("el evento de plataforma propaga el contactId al job de CAPI", () => {
    // Es el eslabón entre «el emisor lo mandó» y «el worker lo puede usar».
    expect(eventos).toMatch(/const contactId = opts\.contactId \?\? \(typeof clean\.contactId === "string" \? clean\.contactId : null\)/);
  });

  it("y con ese id se leen teléfono, correo y el clic del anuncio", () => {
    const select = capi.match(/tx\.contact\.findUnique\(\{[\s\S]*?\}\)/);
    expect(select, "no se encontró la lectura del contacto").toBeTruthy();
    for (const campo of ["phone: true", "email: true", "ctwaClid: true"]) {
      expect(select![0]).toContain(campo);
    }
  });

  it("sin ningún identificador, `user_data` queda vacío (por eso hace falta el contactId)", () => {
    // No es una queja del código: es la razón de ser de todo lo de arriba, escrita donde se vea.
    const build = leer("apps", "worker", "src", "capi-payload.ts");
    expect(build).toMatch(/export function buildUserData/);
    expect(build).toMatch(/\.\.\.\(id\.phone \? \{ ph: \[hashPhone\(id\.phone\)\] \} : \{\}\)/);
    expect(build).toMatch(/\.\.\.\(id\.ctwaClid \? \{ ctwa_clid: id\.ctwaClid \} : \{\}\)/);
  });
});
