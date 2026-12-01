import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AssistantService } from "../src/assistant/assistant.service";
import { runSetupTool, setupToolSpecs, textoDeRecargaAutomatica, resumirCreditos, type SetupToolCtx } from "../src/assistant/setup-tools";
import { sanitizeActions } from "../src/assistant/actions";
import { confirmaciones, confirmacionValida, pedirConfirmacion, TTL_CONFIRMACION_MS } from "../src/assistant/confirmaciones";
import { diagnosticarCuenta } from "../src/assistant/setup-logic";
import type { PrismaService } from "../src/prisma.service";

/**
 * E2 — CUENTA, VIGENCIA, PAGOS Y CRÉDITOS: Convi lo RESUELVE.
 *
 * El escenario que lo motivó (captura del 11-nov): cuenta con la prueba vencida.
 *   Dueño: «el asistente no responde»
 *   Convi: «He informado tu caso al equipo para que te ayuden con la renovación».
 *   Dueño: «ok» → «no puedo probar el asistente porque la vigencia del servicio ha vencido».
 *
 * Las dos respuestas están mal por razones distintas: la primera escala algo que se resuelve
 * con un botón de pago, y la segunda es, directamente, un defecto (la prueba usaba la regla
 * vieja de vigencia).
 */

const prismaFalso = {} as PrismaService;
const ctxBase = (cobros?: SetupToolCtx["cobros"]): SetupToolCtx => ({
  organizationId: "org1",
  userId: "u1",
  cobros,
});

/**
 * EL CATÁLOGO v3 TAL COMO LO DEVUELVE `GET /billing/plans`: tres planes de 30, 60 y 90 días,
 * cada uno con SU recarga a su propio precio.
 *
 * Está acá porque es lo que rompía: este archivo tenía doblado un solo plan, y el código tenía
 * `conversia_creditos_base` escrito a mano. Ese código SOBREVIVE en v3 —es el del Mensual—, así
 * que el daño no era un error visible sino algo peor: Convi mandaba a pagar el MENSUAL a todo el
 * que pidiera pagar, en silencio, ignorando el Bimestral y el Trimestral (que es el destacado).
 * El cliente perdía la posibilidad de elegir y el negocio, la venta del plan largo. Con un solo
 * plan en el doble, los tests seguían verdes.
 */
const PLANES_V3 = [
  { code: "conversia_creditos_base", name: "Mensual", priceClp: 34990, periodDays: 30, highlight: false, features: { conversationCreditsIncluded: 400 }, recarga: { code: "conversia-rec-mensual", name: "400 créditos", credits: 400, priceClp: 34990 } },
  { code: "conversia_creditos_bimestral", name: "Bimestral", priceClp: 69990, periodDays: 60, highlight: false, features: { conversationCreditsIncluded: 800 }, recarga: { code: "conversia-rec-bimestral", name: "400 créditos", credits: 400, priceClp: 34990 } },
  { code: "conversia_creditos_trimestral", name: "Trimestral", priceClp: 74990, periodDays: 90, highlight: true, features: { conversationCreditsIncluded: 1200 }, recarga: { code: "conversia-rec-trimestral", name: "400 créditos", credits: 400, priceClp: 24990 } },
];

/** Lo que devuelve `GET /billing/auto-recharge`: `packs` ya viene filtrado a la recarga SUYA. */
const autoDelTrimestral = {
  unit: "credit",
  enabled: false,
  thresholdRemaining: 50,
  monthlyCapClp: 49980,
  packs: [{ code: "conversia-rec-trimestral", name: "400 créditos", credits: 400, priceClp: 24990 }],
  consentTexto: "Recarga automática: si mis créditos bajan de 50 antes de terminar el período, Conversia cobra 400 créditos por $24.990 a mi medio de pago. Tope: 2 recarga(s) al mes ($49.980), lo puedo cambiar o desactivar en Cobros.",
  recargasPorDefecto: 2,
};

beforeEach(() => confirmaciones._limpiar());

describe("las herramientas de cobro existen y están bien declaradas", () => {
  const specs = setupToolSpecs();
  const todas = [...specs.read, ...specs.write];

  it("las de PAGO son de escritura: no las puede usar quien no tiene permiso de cobros", () => {
    for (const n of ["generarEnlaceDePago", "activarRecargaAutomatica", "desactivarRecargaAutomatica", "reactivarSuscripcion"]) {
      expect(specs.write.some((s) => s.name === n), `${n} debe ser de escritura`).toBe(true);
    }
  });

  it("las de CONSULTA son de lectura", () => {
    for (const n of ["estadoDeCreditos", "verHistorialDeCobros"]) {
      expect(specs.read.some((s) => s.name === n), `${n} debe ser de lectura`).toBe(true);
    }
  });

  it("el tope mensual NO se le declara obligatorio al modelo: lo pone el servidor", () => {
    // Declarado como requerido, el modelo INVENTABA la cifra — y un tope inventado es un cobro
    // autorizado a una tarjeta. Omitido, se usa el tope por defecto del plan (dos recargas de su
    // precio real), que es el mismo que ofrece la pantalla. Nunca se activa sin tope: eso lo
    // comprueba la prueba de más abajo, sobre lo que de verdad se ejecuta.
    const spec = todas.find((s) => s.name === "activarRecargaAutomatica")!;
    expect((spec.inputJsonSchema as { required?: string[] }).required ?? []).not.toContain("topeMensualClp");
    // Y se le dice explícitamente que no la invente, en la descripción del propio campo.
    expect(JSON.stringify(spec.inputJsonSchema)).toMatch(/NO la inventes/);
  });

  it("verPlanes existe y es de lectura: los precios NO se dicen de memoria", () => {
    expect(specs.read.some((s) => s.name === "verPlanes")).toBe(true);
  });

  it("todos los nombres siguen siendo ASCII (OpenAI rechaza la petición entera si no)", () => {
    for (const s of todas) expect(s.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });
});

describe("el catálogo v3: hay TRES planes, no uno", () => {
  it("verPlanes los lee del catálogo, con su período y su recarga", async () => {
    const cobros = {
      plans: vi.fn(async () => PLANES_V3),
      overview: vi.fn(async () => ({ plan: { code: "conversia_creditos_base" }, periodDays: 30, renovacionAutomatica: true })),
    } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "verPlanes", {});
    const p = JSON.parse(r!.content);
    expect(p.planes).toHaveLength(3);
    expect(p.planes.map((x: any) => x.dias)).toEqual([30, 60, 90]);
    // La recarga de CADA plan, que es lo que hacía falta: la del trimestral cuesta menos.
    expect(p.planes[2].recarga).toMatchObject({ creditos: 400, precioClp: 24990 });
    expect(p.planes[0].recarga.precioClp).toBe(34990);
    expect(p.planes[0].esElQueTiene).toBe(true);
    expect(p.diasDelPeriodoActual).toBe(30);
  });

  it("y si no puede leer el catálogo lo DICE, en vez de inventar un precio", async () => {
    const cobros = { plans: vi.fn(async () => []), overview: vi.fn() } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "verPlanes", {});
    expect(r!.isError).toBe(true);
  });
});

describe("generarEnlaceDePago entrega el enlace REAL, no una pantalla", () => {
  const conCatalogo = (extra: Record<string, unknown> = {}) =>
    ({ plans: vi.fn(async () => PLANES_V3), getAutoRecharge: vi.fn(async () => autoDelTrimestral), ...extra }) as unknown as SetupToolCtx["cobros"];

  it("devuelve el botón con la URL del proveedor y el monto que vino de la herramienta", async () => {
    const cobros = conCatalogo({
      checkout: vi.fn(async () => ({ url: "https://pago.flow.cl/abc", amount: 34990, currency: "CLP", provider: "flow" })),
    });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "plan", planCode: "conversia_creditos_base" });
    expect(r?.didWrite).toBe(true);
    const payload = JSON.parse(r!.content);
    expect(payload.url).toBe("https://pago.flow.cl/abc");
    expect(payload.monto).toBe(34990);
    expect(r!.actions?.[0]).toMatchObject({ type: "button", kind: "externo", payload: "https://pago.flow.cl/abc" });
  });

  it("con VARIOS planes y sin decir cuál, PREGUNTA en vez de elegir", async () => {
    // Elegir por el cliente es cobrarle un período que no pidió: entre el mensual y el
    // trimestral hay $40.000 y dos meses de diferencia.
    const checkout = vi.fn();
    const cobros = conCatalogo({ checkout });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "plan" });
    expect(checkout, "no debe cobrar nada todavía").not.toHaveBeenCalled();
    const p = JSON.parse(r!.content);
    expect(p.faltaElegirPlan).toBe(true);
    expect(p.planes).toHaveLength(3);
  });

  it("un código de plan que NO está en venta se rechaza con los que sí", async () => {
    // El modelo puede inventarse un código, o quedarse con uno que el dueño retiró del catálogo
    // (`conversia_v2_base` es el de la unidad vieja). Mandar a pagar un plan que no existe es
    // perder la venta sin que nadie se entere.
    const checkout = vi.fn();
    const cobros = conCatalogo({ checkout });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "plan", planCode: "conversia_v2_base" });
    expect(r!.isError).toBe(true);
    // Y dice los que SÍ hay, para que el dueño no quede adivinando.
    expect(r!.content).toContain("conversia_creditos_trimestral");
    expect(checkout).not.toHaveBeenCalled();
  });

  it("con UN solo plan en venta, no pregunta: lo usa", async () => {
    const checkout = vi.fn(async () => ({ url: "https://pago.flow.cl/u", amount: 34990 }));
    const cobros = { plans: vi.fn(async () => [PLANES_V3[0]]), getAutoRecharge: vi.fn(), checkout } as unknown as SetupToolCtx["cobros"];
    await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "plan" });
    expect(checkout).toHaveBeenCalledWith({ planCode: "conversia_creditos_base" });
  });

  it("un pack sin código usa LA RECARGA DE SU PLAN, no una cualquiera", async () => {
    const buyPackage = vi.fn(async () => ({ url: "https://pago.flow.cl/pack", amount: 24990 }));
    const cobros = conCatalogo({ buyPackage, checkout: vi.fn() });
    await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "pack" });
    expect(buyPackage).toHaveBeenCalledWith({ packCode: "conversia-rec-trimestral" });
  });

  it("y la recarga de OTRO plan se rechaza diciendo cuál le toca", async () => {
    // El servidor la rechaza igual (P3), así que ofrecerla era prometer un 400. Y si pasara,
    // un cliente del Mensual se llevaría los mismos 400 créditos por $10.000 menos.
    const buyPackage = vi.fn();
    const cobros = conCatalogo({ buyPackage, checkout: vi.fn() });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "pack", packCode: "conversia-rec-mensual" });
    expect(r!.isError).toBe(true);
    expect(r!.content).toContain("conversia-rec-trimestral");
    expect(buyPackage).not.toHaveBeenCalled();
  });

  it("sin plan con recarga, lo dice: primero hay que contratar", async () => {
    const cobros = { plans: vi.fn(async () => PLANES_V3), getAutoRecharge: vi.fn(async () => ({ packs: [] })), buyPackage: vi.fn() } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "pack" });
    expect(r!.isError).toBe(true);
    expect(r!.content).toMatch(/contratar un plan/i);
  });

  it("SIN proveedor configurado lo dice y lleva a Cobros, en vez de un botón que no lleva a nada", async () => {
    const cobros = conCatalogo({ checkout: vi.fn(async () => ({ amount: 34990 })) });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "plan", planCode: "conversia_creditos_base" });
    expect(JSON.parse(r!.content).sinEnlace).toBe(true);
    expect(r!.actions?.[0]).toMatchObject({ kind: "interno", payload: "/cobros" });
  });

  it("si el proveedor falla, el error llega al dueño recortado y NO se inventa un enlace", async () => {
    const cobros = conCatalogo({ checkout: vi.fn(async () => { throw new Error("Flow: tarjeta rechazada"); }) });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "generarEnlaceDePago", { tipo: "plan", planCode: "conversia_creditos_base" });
    expect(r!.isError).toBe(true);
    expect(r!.content).toContain("tarjeta rechazada");
    expect(r!.actions ?? []).toEqual([]);
  });
});

describe("lo que cuesta dinero pasa por CONFIRMACIÓN", () => {
  const cobrosConRecarga = (extra: Record<string, unknown> = {}) =>
    ({ getAutoRecharge: vi.fn(async () => autoDelTrimestral), ...extra }) as unknown as SetupToolCtx["cobros"];

  it("activar la recarga NO ejecuta nada: devuelve una confirmación para leer", async () => {
    const setAutoRecharge = vi.fn();
    const cobros = cobrosConRecarga({ setAutoRecharge });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", {});
    expect(setAutoRecharge, "no debe tocar nada antes de confirmar").not.toHaveBeenCalled();
    expect(r!.actions?.[0]?.type).toBe("confirm");
  });

  it("sin argumentos usa la recarga, el umbral y el tope DEL SERVIDOR", async () => {
    // El modelo no tiene que inventar ninguno de los tres. El tope por defecto son dos recargas
    // de su precio REAL ($24.990 × 2), no una cifra redonda que alguien escribió.
    const cobros = cobrosConRecarga({ setAutoRecharge: vi.fn() });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", {});
    const id = (r!.actions![0] as { id: string }).id;
    const guardada = await confirmaciones.tomar(id);
    expect(guardada!.input).toMatchObject({ packCode: "conversia-rec-trimestral", umbral: 50, topeMensualClp: 49980, consent: true, enabled: true });
  });

  it("y el TEXTO que se confirma es el del servidor, el mismo de la pantalla", async () => {
    // Es el consentimiento: lo que vale ante un reclamo es lo que el dueño alcanzó a leer. Convi
    // tenía su propia redacción («tu pack de créditos habitual»), que no decía ni los créditos ni
    // el monto — dos textos distintos para el mismo acto, y el que se guardaba era el del panel.
    const cobros = cobrosConRecarga({ setAutoRecharge: vi.fn() });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", {});
    const texto = JSON.parse(r!.content).texto as string;
    expect(texto).toContain(autoDelTrimestral.consentTexto);
    expect(texto).toContain("400 créditos por $24.990");
    expect(texto).toContain("$49.980");
  });

  it("si el dueño pide OTRO tope, el texto lo dice con sus cifras", async () => {
    // El texto del servidor describe el tope por defecto: usarlo tal cual con otro tope sería
    // hacerle confirmar un monto distinto del que se va a cobrar.
    const cobros = cobrosConRecarga({ setAutoRecharge: vi.fn() });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", { topeMensualClp: 30000 });
    const texto = JSON.parse(r!.content).texto as string;
    expect(texto).toContain("$30.000");
    expect(texto).not.toContain("$49.980");
    // Y con los datos reales de la recarga, no con el código del pack.
    expect(texto).toContain("400 creditos por $24.990");
  });

  it("una recarga que NO es la de su plan se rechaza", async () => {
    const setAutoRecharge = vi.fn();
    const cobros = cobrosConRecarga({ setAutoRecharge });
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", { packCode: "conversia-rec-mensual" });
    expect(r!.isError).toBe(true);
    expect(r!.content).toContain("conversia-rec-trimestral");
    expect(setAutoRecharge).not.toHaveBeenCalled();
  });

  it("NUNCA se activa sin tope: sin plan con recarga ni tope del servidor, no sigue", async () => {
    const cobros = { getAutoRecharge: vi.fn(async () => ({ packs: [] })), setAutoRecharge: vi.fn() } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", {});
    expect(r!.isError).toBe(true);
  });

  it("el tope guardado SIEMPRE es un número positivo", async () => {
    // La garantía de fondo: el tope es lo único que acota un cobro automático a una tarjeta.
    const cobros = cobrosConRecarga({ setAutoRecharge: vi.fn() });
    for (const entrada of [{}, { umbral: 80 }, { topeMensualClp: 30000 }, { packCode: "conversia-rec-trimestral" }]) {
      const r = await runSetupTool(prismaFalso, ctxBase(cobros), "activarRecargaAutomatica", entrada);
      const id = (r!.actions![0] as { id: string }).id;
      const g = await confirmaciones.tomar(id);
      expect(Number((g?.input as any)?.topeMensualClp), JSON.stringify(entrada)).toBeGreaterThan(0);
    }
  });

  it("el texto dice las TRES cifras que importan: qué, cuándo y el tope", () => {
    const t = textoDeRecargaAutomatica({ packCode: "conversia-cred-880", umbral: 100, topeMensualClp: 30000, creditos: 400, precioClp: 24990 });
    expect(t).toContain("400 creditos por $24.990");
    expect(t).toContain("100");
    expect(t).toContain("$30.000");
  });

  it("reactivar la suscripción también confirma: vuelve a cobrar", async () => {
    const r = await runSetupTool(prismaFalso, ctxBase({} as never), "reactivarSuscripcion", {});
    expect(r!.actions?.[0]?.type).toBe("confirm");
  });

  it("apagar la recarga NO confirma: no cuesta nada y no borra nada", async () => {
    const setAutoRecharge = vi.fn(async () => ({}));
    const cobros = { setAutoRecharge } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "desactivarRecargaAutomatica", {});
    expect(setAutoRecharge).toHaveBeenCalledWith({ enabled: false });
    expect(r!.didWrite).toBe(true);
  });
});

describe("ningún código de plan ni precio escrito a mano en el asistente", () => {
  const RAIZ = join(__dirname, "..", "..", "..");
  const leer = (f: string) => readFileSync(join(RAIZ, f), "utf8").replace(/\r\n/g, "\n");
  /** Sin comentarios: este archivo NOMBRA lo que prohíbe y se cazaría a sí mismo. */
  const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const fuentes = ["apps/api/src/assistant/setup-tools.ts", "apps/api/src/assistant/setup-logic.ts", "apps/api/src/assistant/assistant.service.ts"];

  it("ningún archivo del asistente nombra un código de plan concreto", () => {
    // Era el defecto: `conversia_creditos_base` escrito a mano, un plan que el catálogo v3
    // ELIMINA. Al publicarse los planes nuevos, Convi habría contestado «no pude generar el
    // pago» a todo el que pidiera pagar — y ninguna prueba se habría puesto roja.
    for (const f of fuentes) {
      expect(sinComentarios(leer(f)), f).not.toMatch(/conversia_creditos_[a-z]+/);
      expect(sinComentarios(leer(f)), f).not.toMatch(/conversia_v2_[a-z]+/);
    }
  });

  it("ni un precio del catálogo", () => {
    // Un precio escrito acá y otro en el catálogo = Convi prometiendo un monto que el checkout
    // no cobra. Los montos los trae la herramienta, siempre.
    for (const f of fuentes) {
      const src = sinComentarios(leer(f));
      for (const precio of ["24990", "34990", "69990", "74990", "18900", "24.990", "34.990"]) {
        expect(src, `${f} no puede traer ${precio}`).not.toContain(precio);
      }
    }
  });

  it("el plan de un pago sale del catálogo que devuelve el servidor", () => {
    const src = sinComentarios(leer("apps/api/src/assistant/setup-tools.ts"));
    expect(src).toContain("ctx.cobros.plans()");
    expect(src).toContain("faltaElegirPlan");
  });
});

describe("estadoDeCreditos habla del PERÍODO, no solo del saldo", () => {
  it("el cupo vence con el período, así que «te alcanza para N días» va junto al período", () => {
    // Con los tres planes de 30, 60 y 90 días, «te alcanza para 40 días» significa cosas
    // opuestas: en un mensual sobra saldo, en un trimestral al que le quedan 70 días falta. Sin
    // el período no hay con qué distinguirlas, y el cupo del plan NO rueda al siguiente.
    const r = resumirCreditos(
      { balance: 300, consumo7d: 70, periodo: { diasDelPeriodo: 90, diaActual: 34, diasRestantes: 56, llegaAlFin: false, faltanProyectados: 260 } },
      { enabled: false },
    );
    expect(r.periodo).toMatchObject({ diasDelPeriodo: 90, diaActual: 34, llegaAlFin: false });
    expect(r.diasQueAlcanzan).toBe(30);
  });

  it("y el botón de recargar aparece cuando NO llega al fin del período, no por un número fijo", async () => {
    const trimestralQueNoLlega = {
      balance: 300,
      consumo7d: 70,
      periodo: { diasDelPeriodo: 90, diaActual: 34, diasRestantes: 56, llegaAlFin: false, faltanProyectados: 260 },
    };
    const cobros = {
      walletSummary: vi.fn(async () => trimestralQueNoLlega),
      getAutoRecharge: vi.fn(async () => ({ enabled: false })),
    } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "estadoDeCreditos", {});
    expect(r!.actions?.[0]).toMatchObject({ type: "button", payload: "/cobros" });
  });

  it("…y NO aparece cuando sí llega, aunque queden pocos días de saldo", async () => {
    // Un mensual al que le quedan 3 días de período y 5 de saldo no necesita recargar nada.
    const mensualQueLlega = {
      balance: 40,
      consumo7d: 56,
      periodo: { diasDelPeriodo: 30, diaActual: 27, diasRestantes: 3, llegaAlFin: true, faltanProyectados: null },
    };
    const cobros = {
      walletSummary: vi.fn(async () => mensualQueLlega),
      getAutoRecharge: vi.fn(async () => ({ enabled: false })),
    } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "estadoDeCreditos", {});
    expect(r!.actions ?? []).toEqual([]);
  });

  it("sin período medido cae al criterio viejo de los 7 días, no se queda mudo", async () => {
    const cobros = {
      walletSummary: vi.fn(async () => ({ balance: 20, consumo7d: 70 })),
      getAutoRecharge: vi.fn(async () => ({ enabled: false })),
    } as unknown as SetupToolCtx["cobros"];
    const r = await runSetupTool(prismaFalso, ctxBase(cobros), "estadoDeCreditos", {});
    expect(r!.actions?.[0]).toMatchObject({ payload: "/cobros" });
  });
});

describe("la confirmación vive en el SERVIDOR", () => {
  it("al navegador solo le viaja el id y el texto, nunca los argumentos", async () => {
    const c = await pedirConfirmacion({
      organizationId: "org1",
      userId: "u1",
      tool: "activarRecargaAutomatica",
      args: { topeMensualClp: 30000, packCode: "x" },
      texto: "Activar la recarga con tope de $30.000. ¿Confirmas?",
    });
    expect(Object.keys(c).sort()).toEqual(["id", "texto"]);
    expect(JSON.stringify(c)).not.toContain("30000");
  });

  it("se usa UNA SOLA VEZ: pulsar dos veces no cobra dos veces", async () => {
    const c = await pedirConfirmacion({ organizationId: "org1", userId: "u1", tool: "t", args: {}, texto: "texto de prueba" });
    expect(await confirmaciones.tomar(c.id)).not.toBeNull();
    expect(await confirmaciones.tomar(c.id)).toBeNull();
  });

  it("CADUCA a los 10 minutos: una confirmación de ayer no se ejecuta hoy", () => {
    const vieja = { id: "x", organizationId: "org1", userId: "u1", tool: "t", input: {}, texto: "t", creadaEn: Date.now() - TTL_CONFIRMACION_MS - 1 };
    expect(confirmacionValida(vieja, { organizationId: "org1", userId: "u1" })).toBe(false);
  });

  it("solo vale para QUIEN la pidió: otro usuario no puede dispararla", () => {
    const c = { id: "x", organizationId: "org1", userId: "u1", tool: "t", input: {}, texto: "t", creadaEn: Date.now() };
    expect(confirmacionValida(c, { organizationId: "org1", userId: "u1" })).toBe(true);
    expect(confirmacionValida(c, { organizationId: "org1", userId: "u2" })).toBe(false);
    expect(confirmacionValida(c, { organizationId: "org2", userId: "u1" })).toBe(false);
  });

  it("una confirmación inexistente no es válida", () => {
    expect(confirmacionValida(null, { organizationId: "org1", userId: "u1" })).toBe(false);
  });

  it("la acción `confirm` pasa la lista blanca (si no, el botón no llegaría a la pantalla)", () => {
    const limpias = sanitizeActions([{ type: "confirm", id: "a".repeat(12), texto: "Un texto suficientemente largo" }]);
    expect(limpias).toHaveLength(1);
  });
});

describe("el saldo se cuenta, no se inventa", () => {
  it("días que alcanzan = saldo / consumo diario de los últimos 7 días", () => {
    const r = resumirCreditos({ balance: 300, consumo7d: 70 }, { enabled: false });
    expect(r.consumoDiario).toBe(10);
    expect(r.diasQueAlcanzan).toBe(30);
  });

  it("SIN consumo medido no se inventa un pronóstico", () => {
    const r = resumirCreditos({ balance: 300, consumo7d: 0 }, null);
    expect(r.consumoDiario).toBeNull();
    expect(r.diasQueAlcanzan).toBeNull();
  });

  it("refleja si la recarga automática está activa y con qué tope", () => {
    const r = resumirCreditos({ balance: 10 }, { enabled: true, monthlyCapClp: 30000 });
    expect(r.recargaAutomatica).toBe(true);
    expect(r.topeMensualClp).toBe(30000);
  });
});

describe("ESCENARIO 1 — cuenta vencida: se resuelve, no se escala", () => {
  const vencida = {
    orgStatus: "ACTIVE",
    orgBrand: "conversia",
    vigencia: { vigente: false, motivo: "vencida", validUntil: "2026-11-03T00:00:00.000Z", cubiertoHasta: null },
    plan: { code: "conversia_creditos_trial", name: "Prueba", brand: "conversia", priceClp: 0, active: true },
    suscripcion: null,
  };

  it("el bloqueo es DEL CLIENTE y se arregla pagando: NO se escala", () => {
    const d = diagnosticarCuenta(vencida);
    expect(d.puedeCrear).toBe(false);
    expect(d.bloqueos[0].loResuelveElEquipo).toBe(false);
    expect(d.bloqueos[0].comoSeArregla).toMatch(/renovar/i);
  });

  it("la rama «vencida pero pagada» ya NO existe: desde #639 es inalcanzable", () => {
    // Una cuenta con la suscripción viva no puede estar vencida: `evaluarVigencia` manda.
    const d = diagnosticarCuenta({ ...vencida, suscripcion: { status: "ACTIVE", periodEnd: new Date(Date.now() + 86400000).toISOString() } });
    expect(d.bloqueos[0].loResuelveElEquipo).toBe(false);
  });

  it("la ÚNICA excepción que se escala es nuestra: pago registrado sin suscripción", () => {
    const d = diagnosticarCuenta({ ...vencida, pagoRegistradoSinSuscripcion: true });
    expect(d.bloqueos[0].loResuelveElEquipo).toBe(true);
    expect(d.bloqueos[0].que).toMatch(/pago registrado/i);
    expect(d.bloqueos[0].comoSeArregla).toBeNull();
  });
});

describe("el PROMPT le dice que resuelva, no que escale", () => {
  const svc = new AssistantService({} as never, {} as never);
  const prompt = (svc as unknown as { systemPrompt(c: unknown, o: boolean, r?: string): string }).systemPrompt(
    (svc as unknown as { minimalContext(): unknown }).minimalContext(),
    true,
    "/inicio",
  );

  it("tiene el bloque de cuenta y pagos", () => {
    expect(prompt).toContain("CUENTA Y PAGOS");
  });

  it("le prohíbe la frase exacta que dijo en la captura", () => {
    expect(prompt).toMatch(/He informado tu caso al equipo/i);
    expect(prompt).toMatch(/no puedo probar el asistente/i);
  });

  it("le dice que ofrezca el enlace de pago real", () => {
    expect(prompt).toContain("generarEnlaceDePago");
    expect(prompt).toMatch(/Pagar ahora/);
  });

  it("le prohíbe inventar montos", () => {
    expect(prompt).toMatch(/NUNCA inventes precios ni montos/i);
  });

  it("deja UNA sola excepción para escalar, y es la nuestra", () => {
    expect(prompt).toMatch(/loResuelveElEquipo/);
    expect(prompt).toMatch(/UNICA excepcion|ÚNICA excepción/i);
  });

  it("manda REVALIDAR con la herramienta antes de afirmar que quedó listo", () => {
    expect(prompt).toMatch(/REVALIDA/i);
  });
});
