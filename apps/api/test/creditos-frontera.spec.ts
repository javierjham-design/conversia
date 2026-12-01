import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error — script de operación en .mjs, sin tipos: es justo lo que se quiere probar.
import { CLAVE_GOLIVE, decidirOrg, fechaDelGoLive, naceEnCreditos } from "../../../packages/database/scripts/_creditos-frontera.mjs";

/* LA FRONTERA DEL GO-LIVE DE CRÉDITOS.
 *
 * El 1-dic-2026 el go-live avisó de `laboratorio-dental-ayen` —creada el 13-nov, cuatro días
 * después del go-live del 9-nov, con sus 200 créditos de regalo— como si le faltara convertir
 * 200 conversaciones a 2.000 créditos. Diez veces su saldo, recomendado por el propio script.
 * Estas pruebas son para que eso no pueda volver. */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (...p: string[]) => readFileSync(join(RAIZ, ...p), "utf8");

const GOLIVE = new Date("2026-11-09T12:00:00.000Z");

describe("¿nació ya cobrando créditos?", () => {
  it("una cuenta creada DESPUÉS del go-live, sí", () => {
    expect(naceEnCreditos(new Date("2026-11-13T10:00:00.000Z"), GOLIVE)).toBe(true);
  });

  it("una creada ANTES, no: su saldo está en conversaciones", () => {
    expect(naceEnCreditos(new Date("2026-10-15T10:00:00.000Z"), GOLIVE)).toBe(false);
  });

  it("sin frontera conocida, no: que el operador la vea en el ensayo", () => {
    // Saltársela en silencio dejaría un saldo sin convertir y nadie se enteraría.
    expect(naceEnCreditos(new Date("2026-11-13T10:00:00.000Z"), null)).toBe(false);
  });

  it("y sin fecha de creación tampoco", () => {
    expect(naceEnCreditos(null, GOLIVE)).toBe(false);
  });
});

describe("de dónde sale la frontera", () => {
  const prismaFalso = (ajuste: unknown, sello: Date | null) => ({
    platformSetting: { findUnique: async () => ajuste },
    conversationCreditLedger: { findFirst: async () => (sello ? { createdAt: sello } : null) },
  });

  it("de la fila de ajustes, en formato {at}", async () => {
    const d = await fechaDelGoLive(prismaFalso({ value: JSON.stringify({ at: GOLIVE.toISOString() }) }, null));
    expect(d?.toISOString()).toBe(GOLIVE.toISOString());
  });

  it("o de una cadena suelta, si así quedó escrita", async () => {
    const d = await fechaDelGoLive(prismaFalso({ value: GOLIVE.toISOString() }, null));
    expect(d?.toISOString()).toBe(GOLIVE.toISOString());
  });

  it("y si no hay fila, del ÚLTIMO sello de conversión", async () => {
    // Es lo que hace que el arreglo sirva en producción, donde el cobro se encendió el 9-nov y
    // nadie dejó la fecha escrita.
    const d = await fechaDelGoLive(prismaFalso(null, GOLIVE));
    expect(d?.toISOString()).toBe(GOLIVE.toISOString());
  });

  it("la fila MANDA sobre el sello", async () => {
    const otra = new Date("2026-01-01T00:00:00.000Z");
    const d = await fechaDelGoLive(prismaFalso({ value: JSON.stringify({ at: otra.toISOString() }) }, GOLIVE));
    expect(d?.toISOString()).toBe(otra.toISOString());
  });

  it("sin fila ni sello, no se inventa una fecha", async () => {
    expect(await fechaDelGoLive(prismaFalso(null, null))).toBeNull();
  });

  it("una fila con basura no rompe nada", async () => {
    expect(await fechaDelGoLive(prismaFalso({ value: "no soy una fecha" }, null))).toBeNull();
  });
});

describe("qué hacer con cada organización", () => {
  const caso = (x: Record<string, unknown>) =>
    decidirOrg({ creadaEn: new Date("2026-10-15T00:00:00.000Z"), frontera: GOLIVE, selladaEn: null, saldoVigente: 300, graciaUsada: 0, ...x });

  it("sin saldo ni gracia, no hay nada que hacer", () => {
    expect(caso({ saldoVigente: 0 })).toBe("sin_saldo");
    expect(caso({ saldoVigente: 0, graciaUsada: 0 })).toBe("sin_saldo");
  });

  it("pero gracia usada sin saldo SÍ hay que convertirla", () => {
    // Si no, le perdonaríamos la deuda en una unidad y se la cobraríamos en la otra.
    expect(caso({ saldoVigente: 0, graciaUsada: 4 })).toBe("convertir");
  });

  it("con sello, ya está migrada", () => {
    expect(caso({ selladaEn: new Date("2026-11-09T00:00:00.000Z") })).toBe("ya_migrada");
  });

  it("creada después del go-live: nace en créditos, NO se convierte", () => {
    // Este es el caso que casi le multiplicó por 10 el saldo a un cliente real.
    expect(caso({ creadaEn: new Date("2026-11-13T00:00:00.000Z"), saldoVigente: 200 })).toBe("nace_en_creditos");
  });

  it("creada antes y sin sello: esa sí se convierte", () => {
    expect(caso({})).toBe("convertir");
  });

  it("el sello MANDA sobre la frontera", () => {
    // Una cuenta con sello está convertida, aunque la frontera diga cualquier cosa: el sello es
    // un hecho y la frontera es una deducción.
    expect(caso({ creadaEn: new Date("2026-11-13T00:00:00.000Z"), selladaEn: GOLIVE })).toBe("ya_migrada");
  });

  it("sin frontera conocida se convierte: que el operador lo vea", () => {
    expect(caso({ creadaEn: new Date("2026-11-13T00:00:00.000Z"), frontera: null })).toBe("convertir");
  });
});

describe("los dos scripts usan la MISMA regla", () => {
  const saldos = leer("packages", "database", "scripts", "creditos-migrar-saldos.mjs");
  const golive = leer("packages", "database", "scripts", "creditos-golive.mjs");

  it("ninguno decide por su cuenta: los dos llaman a decidirOrg", () => {
    // Dos copias de la regla es como se llegó a que el aviso recomendara lo que la conversión
    // no debe hacer. Cada script tiene que PREGUNTAR, no repetir el criterio.
    for (const [nombre, src] of [["saldos", saldos], ["golive", golive]] as const) {
      expect(src, nombre).toMatch(/import \{[^}]*decidirOrg[^}]*\} from "\.\/_creditos-frontera\.mjs"/);
      expect(src, nombre).toContain("decidirOrg({");
      // Y no puede quedar ninguna comparación de fechas suelta que se salte la función.
      expect(src, nombre).not.toContain("naceEnCreditos(");
    }
  });

  it("el de saldos ACTÚA sobre la respuesta, no solo la calcula", () => {
    // `toContain` de la llamada no alcanza: envolverla en `if (false && …)` la deja presente.
    // Lo que importa es que cada motivo corte el paso con su propio `continue`.
    for (const motivo of ["sin_saldo", "ya_migrada", "nace_en_creditos"]) {
      expect(saldos, motivo).toMatch(new RegExp(`quehacer === "${motivo}"[\\s\\S]{0,420}?continue;`));
    }
    // Y tiene que pedir `createdAt` DE LAS ORGANIZACIONES (hay otros `select` con createdAt).
    const sel = saldos.match(/organization\.findMany\(\{[\s\S]*?select: \{([^}]*)\}/);
    expect(sel, "no se encontró el select de organizaciones").toBeTruthy();
    expect(sel![1]).toContain("createdAt: true");
  });

  it("el go-live solo cuenta las que de verdad hay que convertir", () => {
    // El aviso era el que empujaba a aplicar la conversión equivocada.
    expect(golive).toMatch(/if \(quehacer === "convertir"\) sinMigrar\+\+;/);
    // Y necesita createdAt de las orgs para poder decidir.
    const sel = golive.match(/organization\.findMany\(\{[\s\S]*?select: \{([^}]*)\}/);
    expect(sel![1]).toContain("createdAt: true");
  });

  it("el go-live deja la frontera ESCRITA, y con la fecha deducida, no con hoy", () => {
    // Escribir `now` correría la frontera al día del redespliegue y volvería a marcar como
    // «sin convertir» a todo lo creado en el medio — el mismo defecto, con otra fecha.
    expect(golive).toContain("const frontera = (await fechaDelGoLive(prisma)) ?? new Date();");
    // La clave sale del módulo compartido, no escrita a mano en cada script: dos literales
    // distintos serían dos fronteras distintas y ninguna se notaría.
    expect(golive).toMatch(/import \{ CLAVE_GOLIVE[^}]*\} from "\.\/_creditos-frontera\.mjs"/);
    expect(CLAVE_GOLIVE).toBe("aiCreditsGoLiveAt");
    // Y solo la primera vez: `update: {}` en el upsert es lo que impide pisarla.
    expect(golive).toMatch(/where: \{ key: CLAVE_GOLIVE \},\s*update: \{\},/);
  });
});
