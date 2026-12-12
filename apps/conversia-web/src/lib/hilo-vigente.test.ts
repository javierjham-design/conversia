import { describe, expect, it } from "vitest";
import { cargarSiSigueSeleccionada } from "./hilo-vigente";

/** Una carga que se resuelve cuando el test lo decide (para elegir el orden de llegada). */
function diferida<T>() {
  let resolver!: (v: T) => void;
  const promesa = new Promise<T>((r) => (resolver = r));
  return { promesa, resolver };
}

describe("la bandeja no muestra el hilo de otra conversación", () => {
  it("clic A → B y la carga de A llega DESPUÉS: el hilo queda en B", async () => {
    let sel: string | null = null;
    let hilo: string | null = null;
    const cargas = { A: diferida<string>(), B: diferida<string>() };
    const abrir = (id: "A" | "B") => {
      sel = id;
      return cargarSiSigueSeleccionada(id, () => sel, (x) => cargas[x as "A" | "B"].promesa, (t) => (hilo = t));
    };
    const a = abrir("A");
    const b = abrir("B");
    cargas.B.resolver("hilo de B");
    expect(await b).toBe(true);
    cargas.A.resolver("hilo de A");
    expect(await a).toBe(false); // llegó tarde: no pisa
    expect(sel).toBe("B");
    expect(hilo).toBe("hilo de B");
  });

  it("en orden normal se aplica", async () => {
    let hilo: string | null = null;
    expect(await cargarSiSigueSeleccionada("A", () => "A", async () => "hilo de A", (t) => (hilo = t))).toBe(true);
    expect(hilo).toBe("hilo de A");
  });

  it("si el dueño volvió a la lista (nada seleccionado) tampoco se aplica", async () => {
    let hilo: string | null = null;
    expect(await cargarSiSigueSeleccionada("A", () => null, async () => "hilo de A", (t) => (hilo = t))).toBe(false);
    expect(hilo).toBeNull();
  });
});
