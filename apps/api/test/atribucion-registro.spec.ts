import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerSchema } from "../src/auth/auth.controller";

/**
 * M1 — LA ATRIBUCIÓN DEL REGISTRO: de qué anuncio vino esta cuenta.
 *
 * Es el dato con el que se decide qué campaña sigue y cuál se corta, y se pierde **para siempre
 * en el primer clic**: el `fbclid` está en la URL de la página de aterrizaje y en ninguna otra.
 * Por eso las tres cosas que esta prueba cuida no son detalles de forma:
 *
 *  1. **Un campo desconocido no puede tumbar un registro.** Alguien agrega un `utm_` nuevo a una
 *     campaña y, con un esquema estricto, cada persona que llegue por ese anuncio recibe un 400
 *     al crear su cuenta. El anuncio seguiría gastando.
 *  2. **La IP y el user agent NO se aceptan del cuerpo.** Son los dos datos que más suben la
 *     calidad de coincidencia en Meta; tomándolos del cliente, cualquiera elige con qué IP se
 *     mide su propia conversión. Salen del request.
 *  3. **La primera atribución no se sobrescribe.** Es el anuncio que trajo a la persona; si una
 *     segunda escritura la pisa, la campaña que funcionó no se lleva el crédito.
 */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (p: string) => readFileSync(join(RAIZ, p), "utf8").replace(/\r\n/g, "\n");
/** Sin comentarios: estos bloques NOMBRAN lo que prohíben y se cazarían a sí mismos. */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const service = sinComentarios(leer("apps/api/src/auth/auth.service.ts"));
const controller = sinComentarios(leer("apps/api/src/auth/auth.controller.ts"));

const minimo = { email: "a@b.cl", password: "contrasenia10", name: "Ana", organizationName: "Barbería Ana" };

describe("el esquema del registro acepta la atribución", () => {
  it("con el primer y el último toque, el `fbc`, el `fbp` y el `ref`", () => {
    const r = registerSchema.safeParse({
      ...minimo,
      eventId: "11111111-2222-3333-4444-555555555555",
      attribution: {
        firstTouch: { utm: { utm_source: "ig" }, fbc: "fb.1.1764547200000.abc", at: "2026-12-01T00:00:00.000Z" },
        lastTouch: { utm: { utm_campaign: "barberias" } },
        fbc: "fb.1.1764547200000.abc",
        fbp: "fb.1.123.456",
        ref: "botx",
      },
    });
    expect(r.success, r.success ? "" : JSON.stringify(r.error.issues)).toBe(true);
  });

  it("y una clave que no conoce NO rompe el registro", () => {
    // Sin esto, agregar un `utm_` nuevo a una campaña deja a cada persona que llega por ese
    // anuncio con un 400 al crear su cuenta, mientras el anuncio sigue gastando.
    const r = registerSchema.safeParse({
      ...minimo,
      attribution: { fbc: "fb.1.1.a", inventado: "x", otraCosa: { anidada: true } },
    });
    expect(r.success).toBe(true);
  });

  it("sin atribución también: la mayoría de los registros no vienen de un anuncio", () => {
    expect(registerSchema.safeParse(minimo).success).toBe(true);
  });

  it("pero NO acepta la IP ni el user agent del cuerpo", () => {
    // Aceptarlos sería dejar que cada quien elija con qué IP se mide su conversión.
    const r = registerSchema.safeParse({ ...minimo, attribution: { clientIp: "1.2.3.4", clientUserAgent: "x" } });
    expect(r.success).toBe(true);
    const datos = r.success ? (r.data.attribution as Record<string, unknown> | undefined) : undefined;
    expect(datos).toBeDefined();
    expect(datos).not.toHaveProperty("clientIp");
    expect(datos).not.toHaveProperty("clientUserAgent");
  });

  it("y acota los largos: una cookie manipulada no llena la base", () => {
    const largo = "a".repeat(5000);
    for (const campo of ["fbc", "fbp", "ref"] as const) {
      const r = registerSchema.safeParse({ ...minimo, attribution: { [campo]: largo } });
      expect(r.success, campo).toBe(false);
    }
    expect(registerSchema.safeParse({ ...minimo, eventId: largo }).success).toBe(false);
  });
});

describe("la IP y el user agent los pone el SERVIDOR", () => {
  it("el manejador los saca del request, no del cuerpo", () => {
    expect(controller).toContain("clientIp: clientIp(req)");
    expect(controller).toMatch(/clientUserAgent: typeof req\.headers\["user-agent"\]/);
  });

  it("y el esquema no los declara", () => {
    const bloque = controller.slice(controller.indexOf("export const registerSchema"), controller.indexOf("export { brandFromOrigin }"));
    expect(bloque).not.toContain("clientIp");
    expect(bloque).not.toContain("clientUserAgent");
  });
});

describe("la fila de atribución se escribe UNA vez", () => {
  const bloque = service.slice(service.indexOf("private async guardarAtribucion("), service.indexOf("async sendVerificationEmail("));

  it("si ya hay fila para esa organización, no la toca", () => {
    // La primera es el anuncio que la trajo, y es la que hay que acreditar.
    expect(bloque).toContain("findFirst");
    expect(bloque).toContain("if (ya) return;");
  });

  it("y nunca actualiza: no hay `update` ni `upsert`", () => {
    expect(bloque).not.toContain("signupAttribution.update");
    expect(bloque).not.toContain("signupAttribution.upsert");
  });

  it("sin una sola señal no escribe nada", () => {
    // Una fila vacía en esta tabla parece que la cuenta vino de una campaña, y después no se
    // distingue de las que sí vinieron.
    expect(bloque).toContain("if (!hayAlgo) return null;");
  });

  it("va dentro de `withTenant`, como cualquier tabla de tenant", () => {
    expect(bloque).toContain("this.prisma.withTenant(organizationId");
  });
});

describe("el registro informa el hito con el id del navegador", () => {
  const bloque = service.slice(service.indexOf("await informarHitoCapiApi(this.prisma, this.queues, result.org.id"), service.indexOf("async sendVerificationEmail("));

  it("manda el `eventId` que generó la página", () => {
    // Es lo único que permite a Meta unir el evento del navegador con el del servidor. Sin él la
    // conversión se cuenta dos veces y el costo por adquisición que se ve sale a la mitad.
    expect(bloque).toContain("eventId: input.eventId");
  });

  it("y el `fbc`, el `fbp`, la IP y el user agent", () => {
    for (const campo of ["fbc:", "fbp:", "clientIp:", "clientUserAgent:"]) {
      expect(bloque, campo).toContain(campo);
    }
  });

  it("la atribución se guarda ANTES de informar el hito", () => {
    // El evento de Meta se puede reintentar; la cookie viaja al servidor una sola vez.
    expect(service.indexOf("this.guardarAtribucion(")).toBeLessThan(
      service.indexOf('informarHitoCapiApi(this.prisma, this.queues, result.org.id, "registro"'),
    );
  });
});
