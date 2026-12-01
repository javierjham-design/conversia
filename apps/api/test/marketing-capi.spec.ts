import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import {
  HITOS_DEL_EMBUDO,
  HITOS_SIN_CUENTA,
  construirEventoDelEmbudo,
  decidirEntregaDelEmbudo,
  decidirSenalDelEmbudo,
  esCuentaInterna,
  esHitoSinCuenta,
  fbcDesdeFbclid,
  idDeEvento,
  llaveDeIdempotencia,
  valorSinIva,
} from "@conversia/types";

/**
 * M1 — MEDICIÓN DEL EMBUDO HACIA META.
 *
 * Todo lo que se manda a Meta es IRREVERSIBLE: los eventos entrenan el modelo del conjunto de
 * anuncios y no se pueden borrar. Así que los errores de esta etapa no se arreglan, se pagan —
 * y los cuatro que importan son:
 *
 *   1. **Mandarlo al conjunto de datos equivocado.** Era el estado del código: los eventos del
 *      embudo pasaban por el camino del CAPI por tenant, leían el `metaEventMapping` del cliente
 *      recién creado y se descartaban o se iban a SU conjunto de datos.
 *   2. **Mandarlo dos veces.** El navegador y el servidor envían el mismo evento a propósito; sin
 *      `event_id` compartido, cada conversión se cuenta doble y el costo por adquisición que se
 *      ve en el panel es la mitad del real.
 *   3. **Mandar el valor con IVA.** Meta optimiza por el valor que recibe: con IVA aprende que
 *      cada cliente vale 19 % más de lo que deja y sube la puja hasta que la campaña deja de ser
 *      rentable, sin que nada se vea roto.
 *   4. **Mandar nuestras propias cuentas de prueba.** Le enseña a Meta a buscar gente como
 *      nosotros.
 */

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** Lo que sabe EL EMISOR (quien presencia el hecho, sella y encola). */
const emisor = {
  habilitadoPorEnv: true,
  brand: "conversia",
  hito: "registro" as const,
  yaEnviado: false,
};

/** Lo que sabe EL TRANSPORTE (el worker, al sacar el job de la cola). */
const entrega = {
  habilitadoPorEnv: true,
  habilitadoPorPanel: true,
  tieneDataset: true,
  brand: "conversia",
  hito: "registro" as const,
  esCuentaInterna: false,
};

describe("EL EMISOR: ¿corresponde sellar y encolar esta señal?", () => {
  it("con todo en orden, sí", () => {
    expect(decidirSenalDelEmbudo(emisor)).toEqual({ enviar: true, motivo: "ok" });
  });

  it("la bandera de entorno la detiene", () => {
    expect(decidirSenalDelEmbudo({ ...emisor, habilitadoPorEnv: false }).motivo).toBe("apagado");
  });

  it("TuBot nunca entra: sus datos no entrenan la campaña de Conversia", () => {
    expect(decidirSenalDelEmbudo({ ...emisor, brand: "tubot" }).motivo).toBe("otra_marca");
  });

  it("un hito ÚNICO no se repite…", () => {
    expect(decidirSenalDelEmbudo({ ...emisor, hito: "registro", yaEnviado: true }).motivo).toBe("ya_enviado");
    expect(decidirSenalDelEmbudo({ ...emisor, hito: "whatsapp_conectado", yaEnviado: true }).motivo).toBe("ya_enviado");
  });

  it("…pero la RECARGA sí, porque ocurre muchas veces: lo que no se repite es ESE pago", () => {
    // Sellada como única, solo se informaría la primera y el valor de por vida del cliente que ve
    // Meta quedaría congelado en su primera compra. El sello de una recarga es su referencia, y
    // `yaEnviado` lo contesta esa llave, no el nombre del hito.
    const otra = decidirSenalDelEmbudo({ ...emisor, hito: "recarga", yaEnviado: false, valorClp: 24_990, referencia: "rec-2" });
    expect(otra).toEqual({ enviar: true, motivo: "ok" });
    // La MISMA referencia dos veces sí se detiene: es el mismo pago.
    const misma = decidirSenalDelEmbudo({ ...emisor, hito: "recarga", yaEnviado: true, valorClp: 24_990, referencia: "rec-1" });
    expect(misma.motivo).toBe("ya_enviado");
  });

  it("un hito REPETIBLE sin referencia no se manda", () => {
    // Sin referencia no hay con qué deduplicarlo: el mismo `Purchase` se contaría dos veces en
    // cuanto la pasarela reenvíe el aviso, y el `event_id` de respaldo saldría igual para todos.
    for (const hito of ["recarga", "compra_sin_cuenta"] as const) {
      expect(decidirSenalDelEmbudo({ ...emisor, hito, valorClp: 24_990 }).motivo, hito).toBe("sin_referencia");
      expect(decidirSenalDelEmbudo({ ...emisor, hito, valorClp: 24_990, referencia: "  " }).motivo, hito).toBe("sin_referencia");
    }
    expect(decidirSenalDelEmbudo({ ...emisor, hito: "lead", referencia: "" }).motivo).toBe("sin_referencia");
  });

  it("un pago SIN valor no se manda", () => {
    // Un `Purchase` con valor 0 le enseña a Meta que ese público no vale nada: es peor que no
    // mandarlo.
    for (const hito of ["plan_activado", "recarga"] as const) {
      expect(decidirSenalDelEmbudo({ ...emisor, hito, valorClp: 0, referencia: "r" }).motivo, hito).toBe("sin_valor");
      expect(decidirSenalDelEmbudo({ ...emisor, hito, valorClp: null, referencia: "r" }).motivo, hito).toBe("sin_valor");
    }
  });

  it("los hitos sin valor no lo exigen", () => {
    for (const hito of ["registro", "bot_activo", "whatsapp_conectado"] as const) {
      expect(decidirSenalDelEmbudo({ ...emisor, hito }).enviar, hito).toBe(true);
    }
  });

  it("NO pregunta por el interruptor del panel ni por el dataset", () => {
    // Son cosas del transporte: el emisor no las puede contestar sin salir a buscarlas, y
    // metérselas acá lo obligaría a leer `platform_settings` en el camino de un registro.
    expect(Object.keys(decidirSenalDelEmbudo(emisor))).toEqual(["enviar", "motivo"]);
  });
});

describe("EL TRANSPORTE: ¿corresponde entregársela a Meta?", () => {
  it("con todo en orden, sí", () => {
    expect(decidirEntregaDelEmbudo(entrega)).toEqual({ enviar: true, motivo: "ok" });
  });

  it("hacen falta LAS DOS banderas: el entorno y el interruptor del panel", () => {
    // La de entorno protege el despliegue; la del panel le da al dueño un interruptor que no
    // necesita un deploy. Cualquiera de las dos en OFF detiene todo.
    expect(decidirEntregaDelEmbudo({ ...entrega, habilitadoPorEnv: false }).motivo).toBe("apagado");
    expect(decidirEntregaDelEmbudo({ ...entrega, habilitadoPorPanel: false }).motivo).toBe("interruptor_off");
  });

  it("TuBot nunca entra", () => {
    expect(decidirEntregaDelEmbudo({ ...entrega, brand: "tubot" }).motivo).toBe("otra_marca");
  });

  it("una cuenta INTERNA no se manda, y eso se decide antes que la configuración", () => {
    // El motivo tiene que ser «es nuestra», no «falta el dataset»: son problemas distintos y el
    // segundo mandaría a alguien a configurar algo que está bien.
    const r = decidirEntregaDelEmbudo({ ...entrega, esCuentaInterna: true, tieneDataset: false });
    expect(r.motivo).toBe("cuenta_interna");
  });

  it("sin conjunto de datos no se manda", () => {
    expect(decidirEntregaDelEmbudo({ ...entrega, tieneDataset: false }).motivo).toBe("sin_dataset");
  });

  it("NO vuelve a preguntar el sello: si lo hiciera, no saldría ni un evento", () => {
    // El emisor escribe el sello ANTES de encolar, así que cuando el job llega ya está puesto.
    // Un `yaEnviado` en este extremo daría «ya enviado» para TODO: un apagón total y silencioso
    // de la medición, con los dos interruptores en ON y sin un solo error en los registros.
    expect(decidirEntregaDelEmbudo({ ...entrega, yaEnviado: true } as never)).toEqual({ enviar: true, motivo: "ok" });
  });
});

describe("la llave de idempotencia del sello", () => {
  it("un hito de UNA VEZ se sella con su nombre", () => {
    expect(llaveDeIdempotencia("registro")).toBe("registro");
    expect(llaveDeIdempotencia("whatsapp_conectado", "da-igual")).toBe("whatsapp_conectado");
  });

  it("un hito REPETIBLE se sella con la referencia del hecho", () => {
    // Es lo que permite que la SEGUNDA recarga del mismo cliente sí llegue a Meta.
    expect(llaveDeIdempotencia("recarga", "rec-1")).toBe("recarga:rec-1");
    expect(llaveDeIdempotencia("recarga", "rec-2")).not.toBe(llaveDeIdempotencia("recarga", "rec-1"));
  });
});

describe("los hitos y sus eventos", () => {
  it("activar un plan vale DOS eventos: Subscribe y Purchase", () => {
    // `Subscribe` es lo que ocurrió; `Purchase` es con lo que Meta optimiza por valor. Mandar
    // solo uno deja la campaña optimizando por la señal equivocada.
    expect(HITOS_DEL_EMBUDO.plan_activado.eventos).toEqual(["Subscribe", "Purchase"]);
  });

  it("los hitos del embudo están declarados con su evento", () => {
    expect(Object.keys(HITOS_DEL_EMBUDO).sort()).toEqual([
      "bot_activo",
      "compra_sin_cuenta",
      "lead",
      "plan_activado",
      "recarga",
      "registro",
      "whatsapp_conectado",
    ]);
    expect(HITOS_DEL_EMBUDO.lead.eventos).toEqual(["Lead"]);
    expect(HITOS_DEL_EMBUDO.registro.eventos).toEqual(["CompleteRegistration"]);
    expect(HITOS_DEL_EMBUDO.whatsapp_conectado.eventos).toEqual(["ConversiaWhatsAppConectado"]);
    expect(HITOS_DEL_EMBUDO.recarga.eventos).toEqual(["Purchase"]);
  });

  it("la compra sin cuenta manda los MISMOS dos eventos que activar un plan", () => {
    // Es la misma venta, solo que la plata entra antes de que exista la organización. Si mandara
    // otro par de eventos, la campaña vería dos tipos de conversión donde hay una.
    expect(HITOS_DEL_EMBUDO.compra_sin_cuenta.eventos).toEqual(HITOS_DEL_EMBUDO.plan_activado.eventos);
  });

  it("solo los pagos llevan valor; se repiten el lead y las compras", () => {
    const conValor = Object.entries(HITOS_DEL_EMBUDO).filter(([, v]) => v.conValor).map(([k]) => k);
    expect(conValor.sort()).toEqual(["compra_sin_cuenta", "plan_activado", "recarga"]);
    const repetibles = Object.entries(HITOS_DEL_EMBUDO).filter(([, v]) => !v.unaVez).map(([k]) => k).sort();
    expect(repetibles).toEqual(["compra_sin_cuenta", "lead", "recarga"]);
  });

  it("los hitos SIN cuenta son los que ocurren antes del registro", () => {
    // Importa en el transporte: para estos no hay dueño que cargar ni organización que sellar, y
    // la identidad sale de los extras del job.
    expect([...HITOS_SIN_CUENTA].sort()).toEqual(["compra_sin_cuenta", "lead"]);
    expect(esHitoSinCuenta("lead")).toBe(true);
    expect(esHitoSinCuenta("registro")).toBe(false);
  });

  it("todo hito sin cuenta es repetible: el sello es por organización y no hay ninguna", () => {
    for (const hito of HITOS_SIN_CUENTA) {
      expect(HITOS_DEL_EMBUDO[hito].unaVez, hito).toBe(false);
    }
  });
});

describe("el `fbc` con el formato que Meta exige", () => {
  it("es `fb.1.<ms>.<fbclid>`", () => {
    // Mal armado, Meta lo descarta EN SILENCIO: el evento llega, la calidad de coincidencia baja
    // y no hay ningún error que lo explique. Este literal es el mismo que fija la prueba de
    // `apps/conversia-web/src/lib/atribucion.test.ts`: si una copia cambia, la otra falla.
    expect(fbcDesdeFbclid("abc123", 1_764_547_200_000)).toBe("fb.1.1764547200000.abc123");
  });

  it("el subdominio va fijo en 1", () => {
    expect(fbcDesdeFbclid("x", 1_764_547_200_000).split(".")[1]).toBe("1");
  });
});

describe("el valor va SIN IVA", () => {
  it("convierte los precios del catálogo v3", () => {
    expect(valorSinIva(34_990)).toBe(29_403);
    expect(valorSinIva(69_990)).toBe(58_815);
    expect(valorSinIva(74_990)).toBe(63_017);
    expect(valorSinIva(24_990)).toBe(21_000);
  });

  it("el evento lleva el valor sin IVA, no el precio cobrado", () => {
    // Es la diferencia entre una campaña rentable y una que sube la puja hasta que deja de serlo.
    const e = construirEventoDelEmbudo({
      eventName: "Purchase",
      eventId: "x",
      occurredAt: new Date("2026-12-01T00:00:00Z"),
      identidad: {},
      contexto: { valorClp: 74_990, tipo: "plan" },
      sha256,
    });
    const cd = e.custom_data as Record<string, unknown>;
    expect(cd.value).toBe(63_017);
    expect(cd.value).not.toBe(74_990);
    expect(cd.currency).toBe("CLP");
  });

  it("sin valor no inventa un 0", () => {
    const e = construirEventoDelEmbudo({
      eventName: "CompleteRegistration",
      eventId: "x",
      occurredAt: new Date(),
      identidad: {},
      contexto: {},
      sha256,
    });
    const cd = e.custom_data as Record<string, unknown>;
    expect(cd).not.toHaveProperty("value");
    expect(cd).not.toHaveProperty("currency");
  });
});

describe("el cuerpo del evento", () => {
  const identidad = {
    email: "  Dueno@Ejemplo.CL ",
    phone: "+56 9 1234 5678",
    externalId: sha256("user-1"),
    fbc: "fb.1.1764547200000.abc123",
    fbp: "fb.1.1764547200000.987",
    clientIp: "200.1.2.3",
    clientUserAgent: "Mozilla/5.0",
    country: "CL",
  };

  const evento = construirEventoDelEmbudo({
    eventName: "CompleteRegistration",
    eventId: "uuid-del-navegador",
    occurredAt: new Date("2026-12-01T12:00:00Z"),
    identidad,
    contexto: { vertical: "barberia", eventSourceUrl: "https://conversia.cl/registro" },
    sha256,
  });
  const ud = evento.user_data as Record<string, unknown>;

  it("`action_source` es website y lleva la URL: Meta la exige con website", () => {
    expect(evento.action_source).toBe("website");
    expect(evento.event_source_url).toBe("https://conversia.cl/registro");
  });

  it("hashea el correo normalizado (trim + minúsculas)", () => {
    // Sin normalizar, el mismo correo escrito distinto da hashes distintos y no coincide con nada.
    expect(ud.em).toEqual([sha256("dueno@ejemplo.cl")]);
  });

  it("hashea el teléfono solo con dígitos", () => {
    expect(ud.ph).toEqual([sha256("56912345678")]);
  });

  it("la IP y el user agent van EN CLARO: hasheados son inútiles", () => {
    // Son los dos que más suben la calidad de coincidencia, y Meta los pide sin hashear.
    expect(ud.client_ip_address).toBe("200.1.2.3");
    expect(ud.client_user_agent).toBe("Mozilla/5.0");
  });

  it("`fbc` y `fbp` van tal cual (son identificadores de Meta, no datos personales)", () => {
    expect(ud.fbc).toBe(identidad.fbc);
    expect(ud.fbp).toBe(identidad.fbp);
  });

  it("`external_id` es el que une al mismo dueño entre eventos", () => {
    expect(ud.external_id).toEqual([sha256("user-1")]);
  });

  it("el rubro viaja como `content_category`: es lo que permite leer el costo por rubro", () => {
    expect((evento.custom_data as Record<string, unknown>).content_category).toBe("barberia");
  });

  it("`lead_event_source` dice Conversia, no «TuBot CRM»", () => {
    expect((evento.custom_data as Record<string, unknown>).lead_event_source).toBe("Conversia");
  });

  it("sin identidad no manda campos vacíos", () => {
    // Un `em: [""]` baja la calidad de coincidencia en vez de dejarla igual.
    const vacio = construirEventoDelEmbudo({
      eventName: "PageView",
      eventId: "x",
      occurredAt: new Date(),
      identidad: {},
      contexto: {},
      sha256,
    });
    expect(Object.keys(vacio.user_data as object)).toEqual([]);
  });
});

describe("el `event_id`: la llave de la deduplicación", () => {
  const comun = { organizationId: "org1", hito: "registro" as const, occurredAt: new Date("2026-12-01T12:00:00Z") };

  it("si el navegador lo generó, se reenvía TAL CUAL", () => {
    // Es la única forma de que Meta una el evento del navegador con el del servidor.
    expect(idDeEvento({ ...comun, eventName: "CompleteRegistration", eventIdDelNavegador: "uuid-123" })).toBe("uuid-123");
  });

  it("en un pago sale de la referencia del hecho (el `commerceOrder`), que ya es única", () => {
    expect(idDeEvento({ ...comun, hito: "plan_activado", eventName: "Purchase", referencia: "sub-abc" })).toBe("sub-abc:pur");
  });

  it("los DOS eventos de un plan llevan ids DISTINTOS", () => {
    // Meta deduplica por `event_id`: con el mismo id descartaría el segundo como repetido, y la
    // campaña se quedaría sin la señal de valor.
    const sub = idDeEvento({ ...comun, hito: "plan_activado", eventName: "Subscribe", referencia: "sub-abc" });
    const pur = idDeEvento({ ...comun, hito: "plan_activado", eventName: "Purchase", referencia: "sub-abc" });
    expect(sub).toBe("sub-abc:sub");
    expect(pur).toBe("sub-abc:pur");
    expect(sub).not.toBe(pur);
  });

  it("el del navegador gana sobre la referencia", () => {
    // Si la página de retorno del pago disparó el Pixel con su id, ese es el que hay que usar.
    expect(
      idDeEvento({ ...comun, eventName: "Purchase", eventIdDelNavegador: "uuid-123", referencia: "sub-abc" }),
    ).toBe("uuid-123");
  });

  it("dos borradores distintos NO comparten `event_id`", () => {
    // Era la trampa del id de respaldo: sin referencia, `lead` lo armaba con la organización —que
    // en un borrador está vacía—, así que TODOS los leads salían con el mismo id y Meta los unía
    // en uno. De ahí que un hito repetible sin referencia no se emita.
    const a = idDeEvento({ ...comun, organizationId: "", hito: "lead", eventName: "Lead", referencia: "draft-1" });
    const b = idDeEvento({ ...comun, organizationId: "", hito: "lead", eventName: "Lead", referencia: "draft-2" });
    expect(a).not.toBe(b);
  });

  it("sin navegador ni referencia, el id NO lleva la hora", () => {
    // Con la hora, un reintento del job genera un id nuevo y Meta cuenta el evento dos veces —
    // que es exactamente lo que la deduplicación viene a evitar.
    const a = idDeEvento({ ...comun, hito: "bot_activo", eventName: "ConversiaBotActivo" });
    const b = idDeEvento({ ...comun, hito: "bot_activo", eventName: "ConversiaBotActivo", occurredAt: new Date("2027-01-01T00:00:00Z") });
    expect(a).toBe(b);
    expect(a).toBe("org1:bot_activo:ConversiaBotActivo");
  });
});

describe("cuentas internas", () => {
  const dominiosInternos = ["conversia.cl", "tubot.cl"];

  it("la marca explícita manda", () => {
    expect(esCuentaInterna({ isInternal: true, email: "cliente@gmail.com", dominiosInternos })).toBe(true);
  });

  it("y el dominio del correo también, porque nadie se acuerda de marcarlas", () => {
    expect(esCuentaInterna({ email: "javier@conversia.cl", dominiosInternos })).toBe(true);
    expect(esCuentaInterna({ email: "QA@TuBot.CL", dominiosInternos })).toBe(true);
  });

  it("incluye los subdominios", () => {
    expect(esCuentaInterna({ email: "test@qa.conversia.cl", dominiosInternos })).toBe(true);
  });

  it("un cliente de verdad NO es interno", () => {
    expect(esCuentaInterna({ email: "dueno@clinicasonrisa.cl", dominiosInternos })).toBe(false);
    expect(esCuentaInterna({ isInternal: false, email: "dueno@gmail.com", dominiosInternos })).toBe(false);
  });

  it("no confunde un dominio que solo TERMINA parecido", () => {
    // `noconversia.cl` no es `conversia.cl`. Un `endsWith` sin el punto los confundiría y dejaría
    // de medir a un cliente real.
    expect(esCuentaInterna({ email: "a@noconversia.cl", dominiosInternos })).toBe(false);
  });

  it("tolera basura y una lista vacía sin marcar a nadie", () => {
    expect(esCuentaInterna({ email: "sinarroba", dominiosInternos })).toBe(false);
    expect(esCuentaInterna({ email: null, dominiosInternos })).toBe(false);
    expect(esCuentaInterna({ email: "a@conversia.cl", dominiosInternos: [] })).toBe(false);
    // Y acepta la lista escrita con arroba, que es como la escribiría una persona.
    expect(esCuentaInterna({ email: "a@conversia.cl", dominiosInternos: ["@conversia.cl"] })).toBe(true);
  });
});
