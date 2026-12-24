import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { esJobDelEmbudo, hitoDelSource, PREFIJO_FUNNEL } from "./capi-funnel";

/**
 * M1 — LOS EVENTOS DEL EMBUDO NO PUEDEN TOCAR UN CONJUNTO DE DATOS DE CLIENTE.
 *
 * Es la prueba de regresión del defecto que esta etapa corrige. Los jobs `funnel:*` pasaban por
 * `processCapiJob`, que resuelve el dataset y el token **de la organización del job** — y en un
 * evento del embudo esa organización es el cliente que acaba de registrarse. Pasaba una de dos:
 *
 *  - lo normal, que el cliente nuevo no tenga Meta configurado → el evento se descartaba con un
 *    «Meta no está configurado» en SU actividad, y nuestra campaña nunca recibía la conversión;
 *  - o, si el cliente sí tenía su propio CAPI, **el evento se iba a su conjunto de datos**:
 *    nuestra adquisición entrenando la campaña publicitaria de otra persona.
 *
 * Lo segundo es lo que hace que esto sea una prueba y no un comentario: no es un evento perdido,
 * es un dato nuestro entregado a un tercero.
 *
 * Se vigila en dos niveles porque el riesgo tiene dos formas:
 *  - el **ruteo** (que `main.ts` siga mandando los `funnel:*` al camino nuevo);
 *  - el **aislamiento** (que el camino nuevo no lea nada de tenant, por mucho que alguien «le
 *    agregue el teléfono del contacto para mejorar el match»).
 */

const RAIZ = join(__dirname, "..", "..", "..");
const leer = (p: string) => readFileSync(join(RAIZ, p), "utf8").replace(/\r\n/g, "\n");
/** Sin comentarios: este archivo NOMBRA lo que prohíbe, y se cazaría a sí mismo. */
const sinComentarios = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const funnel = sinComentarios(leer("apps/worker/src/capi-funnel.ts"));
const main = sinComentarios(leer("apps/worker/src/main.ts"));

describe("qué jobs son del embudo", () => {
  it("los reconoce por el prefijo", () => {
    expect(PREFIJO_FUNNEL).toBe("funnel:");
    expect(esJobDelEmbudo("funnel:registro")).toBe(true);
    expect(esJobDelEmbudo("funnel:plan_activado")).toBe(true);
  });

  it("y NO se confunde con los eventos de un tenant", () => {
    // `lead.created` y `lead.status_changed:*` son del CRM del cliente y siguen por su camino.
    for (const s of ["lead.created", "lead.status_changed:agenda", "appointment.confirmed", "manual", ""]) {
      expect(esJobDelEmbudo(s), s).toBe(false);
    }
  });

  it("un `source` del embudo con un hito inventado no se envía", () => {
    // Mejor no mandar nada que mandar un evento con un nombre que Meta no espera: ese evento
    // queda en el conjunto de datos para siempre y no se puede borrar.
    expect(hitoDelSource("funnel:registro")).toBe("registro");
    expect(hitoDelSource("funnel:plan_activado")).toBe("plan_activado");
    expect(hitoDelSource("funnel:recarga")).toBe("recarga");
    expect(hitoDelSource("funnel:lead")).toBe("lead");
    expect(hitoDelSource("funnel:compra_sin_cuenta")).toBe("compra_sin_cuenta");
    expect(hitoDelSource("funnel:lo_que_sea")).toBeNull();
    expect(hitoDelSource("funnel:")).toBeNull();
  });
});

describe("el sello del emisor NO se vuelve a preguntar acá", () => {
  it("este camino no consulta `integration_events`", () => {
    // Es la trampa más cara de esta etapa y no se ve en ninguna pantalla: el emisor escribe el
    // sello ANTES de encolar, así que cuando el job llega ya está puesto. Si el transporte lo
    // consultara, encontraría «ya enviado» para TODO y no saldría ni un evento del embudo —
    // con los dos interruptores en ON, sin un solo error en los registros y con Events Manager
    // mostrando el evento de prueba perfecto.
    expect(funnel).not.toContain("integrationEvent");
    expect(funnel).not.toContain("yaEnviado");
  });

  it("decide con `decidirEntregaDelEmbudo`, que no tiene ese parámetro", () => {
    expect(funnel).toContain("decidirEntregaDelEmbudo");
    expect(funnel).not.toContain("decidirSenalDelEmbudo");
  });
});

describe("los hitos SIN cuenta no van a buscar un dueño que no existe", () => {
  it("se reconocen por el catálogo, no por un `if` con el nombre escrito a mano", () => {
    // Un `hito === "lead"` acá se olvida en cuanto se agregue el tercero.
    expect(funnel).toContain("esHitoSinCuenta(hito)");
  });

  it("y con ellos no se consulta la organización ni el miembro", () => {
    // Un `findUnique` con `id: ""` no encuentra nada, pero igual es un viaje a la base por cada
    // lead del generador — y, peor, dejaría la marca en `tubot` por el valor por defecto, así
    // que NINGÚN lead se mediría.
    expect(funnel).toMatch(/const org = sinCuenta[\s\S]{0,12}\? null/);
    expect(funnel).toMatch(/const miembro = sinCuenta[\s\S]{0,12}\? null/);
    // L2: la marca se resuelve ANTES de leer las credenciales (que ahora son por marca).
    expect(funnel).toMatch(/const brand = sinCuenta \? "conversia"/);
  });

  it("y el `external_id` no se inventa con el correo", () => {
    // El sha del correo sería un identificador DISTINTO del sha del userId que llevarán sus
    // eventos cuando se registre: dos personas para Meta donde hay una.
    expect(funnel).toMatch(/externalId: !sinCuenta && dueno\?\.id/);
  });
});

describe("REGRESIÓN: el camino del embudo está aislado del de los tenants", () => {
  it("no lee el `metaEventMapping` de nadie", () => {
    // Es la tabla donde el cliente configura SU dataset. Leerla acá es exactamente el defecto.
    expect(funnel).not.toContain("metaEventMapping");
  });

  it("no resuelve el token de un tenant", () => {
    expect(funnel).not.toContain("resolveMetaCapiToken");
    expect(funnel).not.toContain("metaBusinessConnection");
    expect(funnel).not.toContain("integrationCredential");
  });

  it("no abre una transacción de tenant", () => {
    // `withTenant` acá significaría estar escribiendo o leyendo dentro del aislamiento de un
    // cliente: ni el registro de nuestros errores de marketing le corresponde a él.
    expect(funnel).not.toContain("withTenant");
  });

  it("el dataset y el token salen de la configuración de PLATAFORMA", () => {
    // L2: por MARCA (`marketing:meta:<marca>`), con la clave de plataforma de antes de respaldo.
    expect(funnel).toContain("CLAVE_MARKETING_META");
    expect(funnel).toContain("claveMarketingMetaDeMarca(brand)");
    expect(funnel).toContain("configMarketingMetaDeMarca(filas, brand)");
    expect(funnel).toContain("config.datasetId");
  });

  it("y el ruteo de la cola manda los `funnel:*` por acá", () => {
    // Sin esto, el aislamiento de arriba no sirve de nada: los jobs seguirían cayendo en el
    // camino por tenant.
    expect(main).toContain("esJobDelEmbudo(job.data.source)");
    expect(main).toContain("processFunnelCapiJob(job.data)");
  });
});

describe("la identidad es la del DUEÑO, no la de un cliente final", () => {
  it("resuelve el usuario dueño de la organización", () => {
    expect(funnel).toContain("organizationUser");
    expect(funnel).toContain("admin.user.findUnique");
  });

  it("el `external_id` es el sha256 del userId, no el id en claro", () => {
    expect(funnel).toMatch(/sha256\(dueno\.id\)/);
    expect(funnel).not.toMatch(/externalId:\s*dueno\?\.id\s*[,}]/);
  });

  it("NO manda el contacto del job como identidad principal", () => {
    // `bot_activo` traía el `contactId` del cliente final —la persona que le escribió al bot por
    // WhatsApp—, así que le mandábamos a Meta el teléfono de un tercero que nunca aceptó nada
    // nuestro, y encima como si fuera el lead. El teléfono del job queda solo como respaldo
    // DETRÁS del dueño.
    expect(funnel).not.toContain("resolveIdentity");
    expect(funnel).not.toContain("contact.findUnique");
    expect(funnel).toMatch(/dueno\?\.phone \?\? job\.contactPhone/);
  });
});

describe("el código de prueba no se cuela en los envíos reales", () => {
  it("`test_event_code` solo con `job.test`", () => {
    // Puesto siempre, los eventos reales no llegan al conjunto de datos y la campaña se queda sin
    // señal — un fallo que no se ve, porque en Events Manager «Probar eventos» todo aparece bien.
    expect(funnel).toMatch(/if \(job\.test && config\.testEventCode\)/);
  });
});
