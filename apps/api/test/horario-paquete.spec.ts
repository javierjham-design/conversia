import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { businessHoursSchema } from "../src/organizations/business-data";
import { businessHoursTrasInstalar, horarioDelPaquete } from "../src/organizations/horario-paquete";

/**
 * Guardián: el horario que instala el paquete del rubro tiene que poder LEERSE.
 *
 * El defecto (30-nov-2026, encontrado corriendo F4 con IA real). Las 26 plantillas traen el
 * horario plano —`{"mon":["10:00-20:00"]}`— y el instalador lo copiaba tal cual a
 * `settings.businessHours`. Pero todo el producto lee `businessHours.hours` con tramos
 * `[{from,to}]`. Comprobado desde fuera con un registro real de barbería: la plantilla decía
 * instalar 10-20 y `GET /settings/hours` devolvía `{"hours":{}}`.
 *
 * Lo que eso le costaba al cliente nuevo, en los 26 rubros: horario en blanco en el panel, el
 * checklist pidiendo para siempre un paso que la plantilla creía dado, y los recordatorios de
 * cita usando las horas tranquilas por defecto en vez de las del negocio.
 *
 * La prueba que de verdad protege es la última: valida LOS DATOS de las 26 plantillas contra
 * el mismo esquema que usa la API. Una plantilla nueva con el horario mal escrito cae aquí.
 */

const PLANTILLAS = join(__dirname, "..", "..", "..", "packages", "database", "seeds", "vertical-templates.json");

type Plantilla = { key: string; version: number; definition: { businessHours?: unknown } };
const plantillas: Plantilla[] = JSON.parse(readFileSync(PLANTILLAS, "utf8"));

describe("Horario que trae el paquete del rubro", () => {
  it("traduce la forma plana a la que lee el producto", () => {
    const hours = horarioDelPaquete({ mon: ["10:00-20:00"], sat: ["10:00-18:00"], sun: [] });
    expect(hours).toEqual({ mon: [{ from: "10:00", to: "20:00" }], sat: [{ from: "10:00", to: "18:00" }], sun: [] });
  });

  it("un día con dos tramos (cierre de mediodía) no se pierde", () => {
    const hours = horarioDelPaquete({ tue: ["09:00-13:00", "15:00-19:00"] });
    expect(hours?.tue).toEqual([
      { from: "09:00", to: "13:00" },
      { from: "15:00", to: "19:00" },
    ]);
  });

  it("conserva el día cerrado como cerrado, no como «sin definir»", () => {
    // `"sun": []` es información del rubro: dice cerrado. Si se omitiera, el panel lo
    // mostraría en blanco y parecería que falta configurarlo.
    expect(horarioDelPaquete({ mon: ["10:00-20:00"], sun: [] })).toHaveProperty("sun", []);
  });

  it("si NINGÚN día tiene horas, no se escribe nada", () => {
    // Escribir un horario sin una sola hora haría que el checklist diera por hecho un paso
    // que el dueño no ha dado.
    expect(horarioDelPaquete({ mon: [], sun: [] })).toBeNull();
    expect(horarioDelPaquete({})).toBeNull();
    expect(horarioDelPaquete(null)).toBeNull();
    expect(horarioDelPaquete("10 a 20")).toBeNull();
  });

  it("descarta lo que no se entiende en vez de escribir basura", () => {
    expect(horarioDelPaquete({ mon: ["de 10 a 20", "10:00-20:00", "25:99-30:00"] })?.mon).toEqual([{ from: "10:00", to: "20:00" }]);
    // Basura en un día no se lleva por delante a los demás…
    expect(horarioDelPaquete({ mon: [""], tue: ["09:00-18:00"] })).toEqual({ mon: [], tue: [{ from: "09:00", to: "18:00" }] });
    // …y si al descartar la basura no queda ninguna hora, no se escribe nada.
    expect(horarioDelPaquete({ mon: [""] })).toBeNull();
    // Horas que no existen en un reloj: `businessHoursSchema` se conforma con `\d{2}:\d{2}` y
    // las dejaría pasar, pero esto entra sin que nadie lo revise y acaba en la agenda.
    expect(horarioDelPaquete({ mon: ["24:00-25:00"], tue: ["09:60-10:00"] })).toBeNull();
  });

  it("una plantilla que ya traiga la forma buena se respeta", () => {
    const hours = horarioDelPaquete({ hours: { mon: [{ from: "08:00", to: "14:00" }] } });
    expect(hours).toEqual({ mon: [{ from: "08:00", to: "14:00" }] });
  });

  it("NO le pisa al dueño el horario que ya configuró", () => {
    // Instalar o reinstalar un rubro no puede borrarle las horas que puso a mano.
    const suyo = { hours: { mon: [{ from: "07:00", to: "23:00" }] } };
    expect(businessHoursTrasInstalar(suyo, { mon: ["10:00-20:00"] })).toBeNull();
  });

  it("conserva los feriados ya cargados y NO arrastra las claves planas viejas", () => {
    const previo = { holidays: ["2026-12-25"], mon: ["09:00-18:00"] }; // clave plana de una instalación vieja
    const res = businessHoursTrasInstalar(previo, { mon: ["10:00-20:00"] });
    expect(res?.holidays).toEqual(["2026-12-25"]);
    expect(res?.hours.mon).toEqual([{ from: "10:00", to: "20:00" }]);
    expect(res).not.toHaveProperty("mon");
  });

  it("el instalador de rubros USA el traductor, no copia el horario tal cual", () => {
    // Sin esto, las pruebas de arriba miran la función y nadie miraría al que la llama: volver
    // a poner `businessHours = definition.businessHours` reviviría el defecto entero en verde.
    const src = readFileSync(join(__dirname, "..", "src", "organizations", "vertical.service.ts"), "utf8").replace(/\r\n/g, "\n");
    expect(src).toContain("businessHoursTrasInstalar(settings.businessHours, definition.businessHours)");
    expect(src, "volvió a copiar el horario plano tal cual, que es el defecto original").not.toMatch(/businessHours\s*=\s*definition\.businessHours/);
  });

  it("las 26 plantillas producen un horario que el ESQUEMA de la API acepta", () => {
    const conHorario = plantillas.filter((p) => p.definition?.businessHours);
    expect(conHorario.length, "ninguna plantilla trae horario: ¿cambió el formato del seed?").toBeGreaterThan(0);

    const malas: string[] = [];
    for (const p of conHorario) {
      const hours = horarioDelPaquete(p.definition.businessHours);
      if (!hours) {
        malas.push(`${p.key} v${p.version}: no se pudo traducir su horario`);
        continue;
      }
      const parsed = businessHoursSchema.safeParse({ hours });
      if (!parsed.success) malas.push(`${p.key} v${p.version}: ${parsed.error.issues[0]?.message}`);
      // Y que de verdad abra algún día: un horario válido pero vacío no sirve de nada.
      if (!Object.values(hours).some((t) => t.length > 0)) malas.push(`${p.key} v${p.version}: no abre ningún día`);
    }
    expect(malas, "estas plantillas instalarían un horario que la plataforma no puede leer").toEqual([]);
  });
});
