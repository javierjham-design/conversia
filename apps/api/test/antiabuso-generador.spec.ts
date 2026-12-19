import { describe, expect, it } from "vitest";
import { MemoryRateStore, RateLimiter } from "../src/common/rate-limit";
import {
  contadoresDelGenerador,
  emitirHuella,
  evaluarBorrador,
  idDeHuellaValida,
  LIMITES_GENERADOR,
  mensajeDeEspera,
  type Limitador,
} from "../src/public/antiabuso-generador";

// L3 (19-dic-2026) — el generador `/crear` cuenta por navegador cuando lo reconoce y por IP solo
// cuando no. Con huella: 3 por huella+navegador y un techo anti-script de 60 por IP. Sin huella:
// 10 por IP y 6 por IP+navegador. Ventana de una hora.

const SECRETO = "secreto-de-prueba";
const IP = "ip-de-la-oficina";

/** Un limitador como el de producción, en memoria, con un reloj que se puede mover. */
function limitador() {
  let ahora = Date.parse("2026-12-19T15:00:00Z");
  const store = new MemoryRateStore(() => ahora);
  const rl = new RateLimiter(store);
  const l: Limitador = { custom: (k, max, v) => rl.check(k, max, v) };
  return { l, avanzar: (min: number) => (ahora += min * 60_000) };
}

const ua = (n: number) => `Mozilla/5.0 (prospecto ${n})`;

describe("L3 — la huella", () => {
  it("una huella emitida es válida y devuelve su id", () => {
    const h = emitirHuella(SECRETO);
    expect(idDeHuellaValida(h, SECRETO)).toBe(h.split(".")[0]);
  });

  it("con otro secreto, mal formada, ausente o con la firma tocada vale como ninguna", () => {
    const h = emitirHuella(SECRETO);
    expect(idDeHuellaValida(h, "otro")).toBeNull();
    expect(idDeHuellaValida(undefined, SECRETO)).toBeNull();
    expect(idDeHuellaValida("", SECRETO)).toBeNull();
    expect(idDeHuellaValida("no-tiene-forma", SECRETO)).toBeNull();
    const [id, firma] = h.split(".");
    const tocada = `${id}.${firma[0] === "A" ? "B" : "A"}${firma.slice(1)}`;
    expect(idDeHuellaValida(tocada, SECRETO)).toBeNull();
    // Inventarse un id con una firma cualquiera no alcanza.
    expect(idDeHuellaValida(`${"x".repeat(16)}.${firma}`, SECRETO)).toBeNull();
  });

  it("con huella cuentan la huella y el techo; sin huella, la IP y la IP+navegador", () => {
    expect(contadoresDelGenerador(IP, "id", "ua").map((c) => [c.regla, c.max])).toEqual([["huella", 3], ["techo_ip", 60]]);
    expect(contadoresDelGenerador(IP, null, "ua").map((c) => [c.regla, c.max])).toEqual([["ip", 10], ["ip_navegador", 6]]);
  });
});

describe("L3 — los contadores", () => {
  it("50 prospectos con su propia huella desde UNA IP: ninguno bloqueado", async () => {
    const { l } = limitador();
    for (let i = 0; i < 50; i++) {
      const id = idDeHuellaValida(emitirHuella(SECRETO), SECRETO);
      expect((await evaluarBorrador(l, IP, id, ua(i))).permitido, `prospecto ${i + 1}`).toBe(true);
    }
  });

  it("el techo anti-script: el 61.º con huella nueva desde la misma IP en la hora queda fuera", async () => {
    const { l } = limitador();
    for (let i = 0; i < LIMITES_GENERADOR.techoIpConHuella; i++) {
      expect((await evaluarBorrador(l, IP, idDeHuellaValida(emitirHuella(SECRETO), SECRETO), ua(i))).permitido).toBe(true);
    }
    const r = await evaluarBorrador(l, IP, idDeHuellaValida(emitirHuella(SECRETO), SECRETO), ua(99));
    expect(r).toMatchObject({ permitido: false, regla: "techo_ip" });
  });

  it("la misma huella: 3 en la hora, el 4.º espera", async () => {
    const { l } = limitador();
    const id = idDeHuellaValida(emitirHuella(SECRETO), SECRETO);
    for (let i = 0; i < 3; i++) expect((await evaluarBorrador(l, IP, id, ua(1))).permitido).toBe(true);
    expect(await evaluarBorrador(l, IP, id, ua(1))).toMatchObject({ permitido: false, regla: "huella" });
  });

  it("sin huella y navegadores distintos: ninguno bloqueado antes del 10.º; el 11.º espera por IP", async () => {
    const { l } = limitador();
    for (let i = 0; i < 10; i++) expect((await evaluarBorrador(l, IP, null, ua(i))).permitido, `sin huella ${i + 1}`).toBe(true);
    expect(await evaluarBorrador(l, IP, null, ua(10))).toMatchObject({ permitido: false, regla: "ip" });
  });

  it("sin huella y el MISMO navegador: 6, el 7.º espera", async () => {
    const { l } = limitador();
    for (let i = 0; i < 6; i++) expect((await evaluarBorrador(l, IP, null, ua(1))).permitido).toBe(true);
    expect(await evaluarBorrador(l, IP, null, ua(1))).toMatchObject({ permitido: false, regla: "ip_navegador" });
  });

  it("los de una IP no le quitan cupo a otra IP", async () => {
    const { l } = limitador();
    for (let i = 0; i < 10; i++) await evaluarBorrador(l, IP, null, ua(i));
    expect((await evaluarBorrador(l, "otra-ip", null, ua(1))).permitido).toBe(true);
  });

  it("la espera es la que de verdad falta: topado a los 20 min de la primera, faltan 40", async () => {
    const { l, avanzar } = limitador();
    const id = idDeHuellaValida(emitirHuella(SECRETO), SECRETO);
    await evaluarBorrador(l, IP, id, ua(1));
    avanzar(20);
    await evaluarBorrador(l, IP, id, ua(1));
    await evaluarBorrador(l, IP, id, ua(1));
    const r = await evaluarBorrador(l, IP, id, ua(1));
    expect(r).toMatchObject({ permitido: false, esperaSeg: 40 * 60 });
    if (!r.permitido) expect(r.mensaje).toMatch(/en 40 minutos/);
  });

  it("pasada la hora vuelve a dejar", async () => {
    const { l, avanzar } = limitador();
    for (let i = 0; i < 7; i++) await evaluarBorrador(l, IP, null, ua(1));
    avanzar(61);
    expect((await evaluarBorrador(l, IP, null, ua(1))).permitido).toBe(true);
  });
});

describe("L3 — el mensaje", () => {
  it("dice cuánto esperar, en español, redondeando hacia arriba", () => {
    expect(mensajeDeEspera(59, "ip")).toMatch(/en un minuto\.$/);
    expect(mensajeDeEspera(61, "ip")).toMatch(/en 2 minutos\.$/);
    expect(mensajeDeEspera(3600, "ip")).toMatch(/en una hora\.$/);
  });

  it("por IP no culpa a la persona: pudieron ser otros en la misma conexión", () => {
    expect(mensajeDeEspera(600, "ip")).toMatch(/^Desde esta conexión/);
    expect(mensajeDeEspera(600, "techo_ip")).not.toMatch(/creaste/);
    expect(mensajeDeEspera(600, "huella")).toMatch(/creaste.*este navegador/);
  });
});
