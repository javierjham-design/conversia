import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { estaEnPrueba, planesParaCambiar, planesQueSeMuestran, textoDePrueba } from "./cobros-planes";

// El catálogo tal como lo devolvió /billing/plans en el sim el 3-dic-2026.
const CATALOGO = [
  { code: "conversia_creditos_base", name: "Mensual", custom: false, isPublic: true, highlight: false },
  { code: "conversia_creditos_bimestral", name: "Bimestral", custom: false, isPublic: true, highlight: false },
  { code: "conversia_creditos_trimestral", name: "Trimestral", custom: false, isPublic: true, highlight: true },
  { code: "conversia_funcionando", name: "Funcionando", custom: false, isPublic: false },
  { code: "conversia_gestionado", name: "Gestionado", custom: false, isPublic: false },
];
const codigos = (xs: { code: string }[]) => xs.map((x) => x.code);

describe("planesQueSeMuestran — solo el catálogo vigente", () => {
  it("en la prueba: los tres públicos, ninguno retirado", () => {
    expect(codigos(planesQueSeMuestran(CATALOGO, "conversia_creditos_trial"))).toEqual([
      "conversia_creditos_base",
      "conversia_creditos_bimestral",
      "conversia_creditos_trimestral",
    ]);
  });
  it("quien TIENE un plan retirado lo sigue viendo (es lo que paga), pero no el otro retirado", () => {
    expect(codigos(planesQueSeMuestran(CATALOGO, "conversia_funcionando"))).toContain("conversia_funcionando");
    expect(codigos(planesQueSeMuestran(CATALOGO, "conversia_funcionando"))).not.toContain("conversia_gestionado");
  });
  it("una API vieja sin `isPublic` no esconde nada", () => {
    expect(planesQueSeMuestran([{ code: "x", custom: false }], null)).toHaveLength(1);
  });
});

describe("planesParaCambiar — «Pasarme al … el próximo período»", () => {
  it("nunca ofrece un plan retirado (el defecto: «Pasarme al Funcionando»)", () => {
    const r = codigos(planesParaCambiar(CATALOGO, "conversia_creditos_base", null));
    expect(r).toEqual(["conversia_creditos_bimestral", "conversia_creditos_trimestral"]);
  });
  it("ni el actual ni el que ya pidió", () => {
    expect(codigos(planesParaCambiar(CATALOGO, "conversia_creditos_base", "conversia_creditos_trimestral"))).toEqual([
      "conversia_creditos_bimestral",
    ]);
  });
  it("ni uno «a medida»", () => {
    expect(planesParaCambiar([{ code: "m", custom: true, isPublic: true }], null, null)).toEqual([]);
  });
});

describe("estaEnPrueba", () => {
  const casos: [string, Parameters<typeof estaEnPrueba>[0], boolean][] = [
    ["suscripción TRIALING (lo que manda la API)", { plan: { code: "conversia_creditos_trial" }, subscription: { status: "TRIALING" } }, true],
    ["prueba activa aunque el estado venga raro", { plan: { code: "x" }, subscription: { status: "ACTIVE" }, billing: { trial: { state: "active" } } }, true],
    ["plan que no está en el catálogo contratable", { plan: { code: "conversia_creditos_trial" }, subscription: { status: "ACTIVE" } }, true],
    ["plan del catálogo y activo", { plan: { code: "conversia_creditos_base" }, subscription: { status: "ACTIVE" } }, false],
    ["plan retirado pero contratado (grandfathering)", { plan: { code: "conversia_funcionando" }, subscription: { status: "ACTIVE" } }, false],
    ["sin datos todavía", null, false],
  ];
  for (const [nombre, me, esperado] of casos) {
    it(nombre, () => expect(estaEnPrueba(me, CATALOGO)).toBe(esperado));
  }
  it("con el catálogo sin cargar no decide por «no está en el catálogo»", () => {
    expect(estaEnPrueba({ plan: { code: "conversia_creditos_base" }, subscription: { status: "ACTIVE" } }, [])).toBe(false);
  });
});

describe("textoDePrueba — lo que se dice en la prueba en vez de «renovamos tu Prueba»", () => {
  const ahora = new Date("2026-12-03T05:00:00Z");
  it("cuándo termina (en la hora de Chile) y cuántos días quedan", () => {
    const t = textoDePrueba({ billing: { trial: { state: "active", endsAt: "2026-12-10T04:47:19Z", daysLeft: 7 } } }, ahora);
    expect(t).toContain("termina el 10 de diciembre");
    expect(t).toContain("quedan 7 días");
    expect(t).toContain("Elige un plan");
    expect(t).not.toMatch(/volvemos a cobrar|renov/i);
  });
  it("singular con un día", () => {
    expect(textoDePrueba({ billing: { trial: { state: "active", endsAt: "2026-12-04T04:00:00Z", daysLeft: 1 } } }, ahora)).toContain("queda 1 día");
  });
  it("vencida: lo dice, sin fecha", () => {
    expect(textoDePrueba({ billing: { trial: { state: "expired", endsAt: "2026-12-01T00:00:00Z", daysLeft: 0 } } }, ahora)).toMatch(/terminó/);
  });
  it("sin datos de la prueba: igual llama a elegir", () => {
    expect(textoDePrueba({ subscription: { status: "TRIALING" } }, ahora)).toMatch(/Elige un plan/);
  });
});

describe("la pantalla de Cobros usa estas reglas", () => {
  const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\{?\s*\/\/.*$/gm, "");
  const src = sinComentarios(readFileSync(join(__dirname, "..", "app", "cobros", "page.tsx"), "utf8"));

  it("filtra el catálogo y los cambios de plan con las funciones de acá", () => {
    expect(src).toContain("planesQueSeMuestran(");
    expect(src).toContain("planesParaCambiar(");
    expect(src).toContain("estaEnPrueba(");
  });

  it("en la prueba no promete «volvemos a cobrar tu Prueba»: la renovación cuelga de !enPrueba", () => {
    expect(src).toMatch(/!enPrueba && me\?\.subscription && me\.subscription\.periodEnd/);
  });

  it("el texto de la recarga automática se muestra UNA vez (no una por tarjeta)", () => {
    expect(src.match(/\{elegido\.consentTexto\}/g)).toHaveLength(1);
    expect(src).not.toMatch(/\{p\.consentTexto\}/);
  });

  it("el plan destacado (`highlight`) se marca", () => {
    expect(src).toMatch(/p\.highlight/);
  });
});
