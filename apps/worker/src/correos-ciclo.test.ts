import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CORREOS_DEL_CICLO,
  HITOS_DEL_BORRADOR,
  recordatorioDelBorrador,
  redactarCorreoDelBorrador,
  DIA_DEL_AVISO,
  HORAS_SIN_WHATSAPP,
  PALABRAS_POR_DEFECTO,
  decidirCorreo,
  diaDeLaPrueba,
  esTransaccional,
  pieDelCorreo,
  redactarCorreo,
  type EstadoDeLaCuenta,
} from "@conversia/agents";

/**
 * M5 — LOS CORREOS DEL CICLO DE VIDA.
 *
 * Alguien llega de un anuncio, crea su cuenta, arma su bot y se queda a mitad de camino — no
 * porque el producto no sirva, sino porque conectar WhatsApp es el paso difícil y nadie le volvió
 * a hablar. Estos correos son lo único que acompaña ese tramo.
 *
 * Lo que esta prueba cuida, en orden de lo que cuesta:
 *
 *  1. **Mandar tres el mismo día.** Alguien con 6 días sin conectar cumple varias condiciones a
 *     la vez. Tres correos juntos es la forma más rápida de que marque «spam», y entonces se
 *     pierden también los que sí importaban.
 *  2. **Decir algo falso.** «Te quedan 2 días» con la prueba ya vencida es una mentira en un
 *     correo automático: peor que el silencio, porque se nota que nadie lo está mirando.
 *  3. **Hablarle del rubro equivocado.** Un correo que le dice «sus pacientes» a un barbero
 *     anuncia que esto no fue escrito para él.
 *  4. **Mandar marketing sin link de baja.** Es un problema legal, y así se termina en una lista
 *     de bloqueo con todo el dominio adentro.
 */

const AHORA = new Date("2026-12-10T12:00:00Z");
const haceHoras = (h: number) => new Date(AHORA.getTime() - h * 3_600_000);
const haceDias = (d: number) => new Date(AHORA.getTime() - d * 86_400_000);

const base: EstadoDeLaCuenta = {
  creadaEn: haceDias(1),
  pruebaDesde: haceDias(1),
  diasDePrueba: 7,
  whatsappConectado: true,
  botRespondio: false,
  planActivo: false,
  pausada: false,
  yaEnviados: [],
  dadoDeBaja: false,
  ahora: AHORA,
};

describe("uno por vez, y el más urgente primero", () => {
  it("la bienvenida va primero, aunque ya cumpla otras condiciones", () => {
    // Es el correo que explica qué sigue: los demás no se entienden sin él.
    const reciénRegistradoYSinWhatsapp = { ...base, whatsappConectado: false, creadaEn: haceDias(6), pruebaDesde: haceDias(6) };
    expect(decidirCorreo(reciénRegistradoYSinWhatsapp)).toBe("bienvenida");
  });

  it("alguien con 6 días y sin WhatsApp recibe UNO, no tres", () => {
    // Cumple bienvenida, sin_whatsapp y día 5 a la vez.
    const e = { ...base, whatsappConectado: false, creadaEn: haceDias(6), pruebaDesde: haceDias(6), yaEnviados: ["bienvenida"] };
    const primero = decidirCorreo(e)!;
    expect(primero).toBe("dia_5");
    // Y al siguiente paso del ciclo, el que queda.
    expect(decidirCorreo({ ...e, yaEnviados: ["bienvenida", "dia_5"] })).toBe("sin_whatsapp");
    expect(decidirCorreo({ ...e, yaEnviados: ["bienvenida", "dia_5", "sin_whatsapp"] })).toBeNull();
  });

  it("y el «te quedan 2 días» NO se manda DESPUÉS de haber avisado que venció", () => {
    // Pasa de verdad: si el ciclo estuvo caído entre el día 4 y el 8, esa cuenta recibe primero
    // «tu asistente está en pausa» y en la pasada siguiente le tocaría el del día 5. Decirle
    // «te quedan 2 días» justo después de avisarle que se le acabó es una contradicción en dos
    // correos seguidos, y lo que queda claro es que nadie está mirando.
    //
    // Lo encontré mutando: quitar el tope superior del día 5 no rompía ninguna prueba, porque
    // `prueba_vencida` lo tapaba mientras no se hubiera enviado.
    const cicloCaido = { ...base, creadaEn: haceDias(9), pruebaDesde: haceDias(9), yaEnviados: ["bienvenida", "prueba_vencida"] };
    expect(decidirCorreo(cicloCaido)).toBeNull();
  });

  it("la prueba VENCIDA gana sobre «te quedan 2 días»", () => {
    // Decirle que le quedan dos días cuando ya venció es una mentira, y se nota.
    const vencida = { ...base, creadaEn: haceDias(9), pruebaDesde: haceDias(9), yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(vencida)).toBe("prueba_vencida");
  });

  it("«bot activo» gana sobre los de la prueba: es la única buena noticia", () => {
    // Mezclarla con un recordatorio de vencimiento la convierte en un cobro.
    const e = { ...base, botRespondio: true, creadaEn: haceDias(6), pruebaDesde: haceDias(6), yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(e)).toBe("bot_activo");
  });

  it("y cada uno se manda UNA sola vez", () => {
    // El ciclo corre cada hora: sin el sello, el mismo correo sale 24 veces al día.
    const e = { ...base, yaEnviados: [...CORREOS_DEL_CICLO], whatsappConectado: false, creadaEn: haceDias(9), pruebaDesde: haceDias(9), botRespondio: true, pausada: true };
    expect(decidirCorreo(e)).toBeNull();
  });
});

describe("quién NO recibe", () => {
  it("quien se dio de baja no recibe NINGUNO, ni «uno último»", () => {
    const e = { ...base, dadoDeBaja: true, yaEnviados: [] };
    expect(decidirCorreo(e)).toBeNull();
  });

  it("quien YA PAGA no recibe los de la prueba", () => {
    // Decirle que se le acaba algo que ya compró es confuso y lo hace dudar de su propio cobro.
    const pagando = { ...base, planActivo: true, creadaEn: haceDias(9), pruebaDesde: haceDias(9), yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(pagando)).toBeNull();
  });

  it("…pero sí la buena noticia de que su bot funcionó", () => {
    const pagando = { ...base, planActivo: true, botRespondio: true, yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(pagando)).toBe("bot_activo");
  });
});

describe("los plazos", () => {
  it("el de WhatsApp espera 24 h: antes es atosigar", () => {
    expect(HORAS_SIN_WHATSAPP).toBe(24);
    const sinConectar = { ...base, whatsappConectado: false, yaEnviados: ["bienvenida"] };
    expect(decidirCorreo({ ...sinConectar, creadaEn: haceHoras(23) })).toBeNull();
    expect(decidirCorreo({ ...sinConectar, creadaEn: haceHoras(24) })).toBe("sin_whatsapp");
  });

  it("y a quien SÍ conectó no se le manda nunca", () => {
    const e = { ...base, whatsappConectado: true, creadaEn: haceDias(10), pruebaDesde: null, yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(e)).toBeNull();
  });

  it("el aviso del día 5 no sale el 4 ni después de vencer", () => {
    expect(DIA_DEL_AVISO).toBe(5);
    const e = { ...base, yaEnviados: ["bienvenida"] };
    expect(decidirCorreo({ ...e, pruebaDesde: haceDias(4) })).toBeNull();
    expect(decidirCorreo({ ...e, pruebaDesde: haceDias(5) })).toBe("dia_5");
    expect(decidirCorreo({ ...e, pruebaDesde: haceDias(6) })).toBe("dia_5");
    // El 7 ya venció: le toca el otro correo.
    expect(decidirCorreo({ ...e, pruebaDesde: haceDias(7) })).toBe("prueba_vencida");
  });

  it("el día de la prueba se cuenta desde su inicio, no desde el registro", () => {
    // Para las cuentas que ya estaban, el inicio se estampó al desplegar: contar desde el
    // registro les mandaría «tu prueba venció» el mismo día.
    expect(diaDeLaPrueba({ pruebaDesde: haceDias(3), ahora: AHORA })).toBe(3);
    expect(diaDeLaPrueba({ pruebaDesde: null, ahora: AHORA })).toBeNull();
  });

  it("sin inicio de prueba no se manda ninguno de los de la prueba", () => {
    const e = { ...base, pruebaDesde: null, yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(e)).toBeNull();
  });

  it("una cuenta pausada recibe el de vencida aunque el día no calce", () => {
    // Se puede pausar por saldo antes del plazo: lo que importa es que su bot está detenido.
    const e = { ...base, pausada: true, pruebaDesde: haceDias(2), yaEnviados: ["bienvenida"] };
    expect(decidirCorreo(e)).toBe("prueba_vencida");
  });
});

describe("el texto habla del rubro", () => {
  const dental = { contacto: "Paciente", contactos: "Pacientes", cita: "Cita", citas: "Citas" };
  const barberia = { contacto: "Cliente", contactos: "Clientes", cita: "Reserva", citas: "Reservas" };
  const datos = (palabras: typeof dental) => ({
    nombreDelNegocio: "Clínica Sonrisa",
    palabras,
    diasRestantes: 2,
    respondidos: 18,
    agendadas: 3,
    urlCanales: "https://conversia.cl/canales",
    urlCobros: "https://conversia.cl/cobros",
    urlBaja: "https://conversia.cl/baja/abc",
  });

  it("a una clínica le habla de pacientes; a una barbería, de clientes", () => {
    expect(redactarCorreo("prueba_vencida", datos(dental)).cuerpo).toContain("pacientes");
    expect(redactarCorreo("prueba_vencida", datos(barberia)).cuerpo).toContain("clientes");
    expect(redactarCorreo("prueba_vencida", datos(barberia)).cuerpo).not.toContain("paciente");
  });

  it("y de citas o de reservas, según corresponda", () => {
    expect(redactarCorreo("dia_5", datos(dental)).cuerpo).toContain("citas");
    expect(redactarCorreo("dia_5", datos(barberia)).cuerpo).toContain("reservas");
  });

  it("con una sola cita usa el singular", () => {
    const uno = redactarCorreo("dia_5", { ...datos(barberia), agendadas: 1 }).cuerpo;
    expect(uno).toContain("1</b> reserva");
    expect(uno).not.toContain("1</b> reservas");
  });

  it("ningún correo deja un hueco de plantilla sin rellenar", () => {
    // Un `{nombre}` crudo en el correo parece un error del sistema, y el cliente lo lee.
    for (const c of CORREOS_DEL_CICLO) {
      const { asunto, cuerpo } = redactarCorreo(c, datos(dental));
      expect(asunto, c).not.toMatch(/\{|\}|undefined|null|NaN/);
      expect(cuerpo, c).not.toMatch(/\{[a-zA-Z]|undefined|null|NaN/);
      expect(asunto.length, c).toBeGreaterThan(10);
    }
  });

  it("sin los números del asistente, el correo del día 5 no inventa ceros", () => {
    // «0 mensajes respondidos» como logro es peor que no mostrar la lista.
    const sinDatos = redactarCorreo("dia_5", { ...datos(barberia), respondidos: null, agendadas: null }).cuerpo;
    expect(sinDatos).not.toContain("<li>");
  });

  it("el de WhatsApp promete lo que la coexistencia de verdad hace", () => {
    // Es la duda que frena a todos: «¿tengo que cambiar de número?».
    const c = redactarCorreo("sin_whatsapp", datos(barberia)).cuerpo;
    expect(c).toMatch(/el número que ya usas/i);
    expect(c).toMatch(/no hay que cambiar de número/i);
  });

  it("el de bot activo pide tarjeta de CRÉDITO, que es la que sirve para la recarga", () => {
    expect(redactarCorreo("bot_activo", datos(barberia)).cuerpo).toMatch(/tarjeta de crédito/i);
  });

  it("y el de prueba vencida dice que no perdió nada", () => {
    const c = redactarCorreo("prueba_vencida", datos(barberia)).cuerpo;
    expect(c).toMatch(/No perdiste nada/i);
    expect(c).toMatch(/siguen llegando a tu Bandeja/i);
  });

  it("las palabras por defecto son de un negocio cualquiera, no de una clínica", () => {
    // El default lo recibe quien no eligió rubro: «cliente» le calza a casi todos; «paciente», no.
    expect(PALABRAS_POR_DEFECTO.contacto).toBe("cliente");
  });
});

describe("el generador abandonado", () => {
  const base2 = { creadoEn: haceHoras(3), ahora: AHORA, enviados: [] as string[], materializado: false, tieneCorreo: true, vencido: false };

  it("a las 2 h, el primero", () => {
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(2) })).toBe("2h");
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(1) })).toBeNull();
  });

  it("a las 48 h, el segundo", () => {
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(48), enviados: ["2h"] })).toBe("48h");
  });

  it("un borrador de tres días recibe el ÚLTIMO, no los dos seguidos", () => {
    // Si se evaluara el de 2 h primero, alguien que estuvo tres días sin mirarlo recibiría los
    // dos correos con una hora de diferencia.
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(72) })).toBe("48h");
  });

  it("se decide por lo YA ENVIADO, no por una ventana de tiempo", () => {
    // Una ventana («entre 2 y 3 horas») manda dos veces si el ciclo corre dos veces en ese
    // rango, y no manda NUNCA si el proceso estuvo caído justo esa hora.
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(50), enviados: ["2h", "48h"] })).toBeNull();
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(50), enviados: ["48h"] })).toBe("2h");
  });

  it("sin correo no hay a quién escribirle", () => {
    expect(recordatorioDelBorrador({ ...base2, tieneCorreo: false })).toBeNull();
  });

  it("si YA se registró, no se le recuerda nada", () => {
    // El borrador se materializó: ya tiene cuenta y le toca el ciclo de las cuentas.
    expect(recordatorioDelBorrador({ ...base2, materializado: true })).toBeNull();
  });

  it("y si el borrador venció, tampoco: el enlace ya no sirve", () => {
    // Mandar un correo con un enlace muerto es peor que no mandarlo.
    expect(recordatorioDelBorrador({ ...base2, creadoEn: haceHoras(80), vencido: true })).toBeNull();
  });

  it("los dos hitos son 2 h y 48 h", () => {
    expect(HITOS_DEL_BORRADOR.map((h) => h.clave).sort()).toEqual(["2h", "48h"]);
  });

  it("el correo lleva al BORRADOR, no al registro", () => {
    // Lo que hace volver es ver su propio asistente contestando, no un formulario.
    const d = { nombreDelNegocio: "Barbería Lucas", palabras: PALABRAS_POR_DEFECTO, urlBorrador: "https://conversia.cl/crear?t=abc", urlBaja: "https://conversia.cl/x" };
    for (const h of ["2h", "48h"] as const) {
      const { asunto, cuerpo } = redactarCorreoDelBorrador(h, d);
      expect(cuerpo, h).toContain("https://conversia.cl/crear?t=abc");
      expect(cuerpo, h).not.toContain("/registro");
      expect(asunto, h).not.toMatch(/\{|undefined|null/);
    }
  });

  it("y habla del rubro, igual que los demás", () => {
    const dental = { contacto: "Paciente", contactos: "Pacientes", cita: "Cita", citas: "Citas" };
    const c = redactarCorreoDelBorrador("2h", { nombreDelNegocio: "Clínica", palabras: dental, urlBorrador: "u", urlBaja: "b" }).cuerpo;
    expect(c).toContain("pacientes");
  });
});

describe("el cableado del ciclo", () => {
  const src = readFileSync(join(__dirname, "correos-ciclo.ts"), "utf8");
  const main = readFileSync(join(__dirname, "main.ts"), "utf8");

  it("el sello se escribe ANTES de mandar", () => {
    // Si el proceso muere entre medio preferimos perder un correo a mandar el mismo dos veces:
    // lo primero no se nota, lo segundo hace que marquen «spam» y arrastra el dominio.
    expect(src.indexOf("integrationEvent" + "\n")).toBeLessThan(src.length);
    const sello = src.indexOf("provider: PROVEEDOR_DEL_SELLO, type: cual");
    const envio = src.indexOf("await enviar(ctx.to");
    expect(sello).toBeGreaterThan(-1);
    expect(envio).toBeGreaterThan(-1);
    expect(sello).toBeLessThan(envio);
  });

  it("sin enlace de baja NO se manda", () => {
    expect(src).toMatch(/if \(pie === null\) \{[\s\S]{0,400}return false;/);
  });

  it("solo toca la marca Conversia", () => {
    // TuBot está en producción y no recibe nada de esto.
    expect(src).toMatch(/brand: "conversia"/);
  });

  it("las palabras salen del catálogo de rubros, no escritas en el correo", () => {
    expect(src).toContain("INDUSTRIES.find");
  });

  it("y el ciclo está registrado en el worker", () => {
    // Sin esto, todo lo anterior es código que nunca corre.
    expect(main).toContain("startCorreosDelCiclo()");
  });

  it("el borrador abandonado también", () => {
    expect(src).toContain("revisarBorradoresAbandonados(new Date())");
  });
});

describe("el link de baja", () => {
  it("solo la bienvenida es transaccional", () => {
    // Es la respuesta a un acto de la persona. Los demás los decidimos nosotros.
    expect(esTransaccional("bienvenida")).toBe(true);
    for (const c of CORREOS_DEL_CICLO.filter((x) => x !== "bienvenida")) {
      expect(esTransaccional(c), c).toBe(false);
    }
  });

  it("un correo no transaccional SIN enlace de baja devuelve null: no se manda", () => {
    // Mandarlo «esta vez» sin baja es exactamente cómo se termina en una lista de bloqueo, y
    // arrastra todo el dominio.
    for (const c of CORREOS_DEL_CICLO.filter((x) => x !== "bienvenida")) {
      expect(pieDelCorreo(c, null), c).toBeNull();
      expect(pieDelCorreo(c, ""), c).toBeNull();
    }
  });

  it("con enlace, el pie lo incluye y aclara qué se sigue recibiendo", () => {
    // Si no se aclara, la gente cree que se da de baja de los avisos de su cobro y no toca nada.
    const pie = pieDelCorreo("dia_5", "https://conversia.cl/baja/abc")!;
    expect(pie).toContain("https://conversia.cl/baja/abc");
    expect(pie).toMatch(/cobros te van a llegar igual/i);
  });

  it("la bienvenida no necesita enlace y no se bloquea por eso", () => {
    expect(pieDelCorreo("bienvenida", null)).toBe("");
  });
});
