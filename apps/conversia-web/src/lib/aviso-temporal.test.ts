import { afterEach, describe, expect, it, vi } from "vitest";
import { DURACION_AVISO_MS, mostrarAvisoTemporal } from "./aviso-temporal";

afterEach(() => {
  vi.useRealTimers();
});

describe("el éxito de «Cambiarme» se alcanza a leer", () => {
  it("se muestra YA y se retira a los 3 s, no en la misma pasada", () => {
    vi.useFakeTimers();
    const vistos: (string | null)[] = [];
    mostrarAvisoTemporal((t) => vistos.push(t), "¡Te cambiaste al plan de Créditos IA!");
    expect(vistos).toEqual(["¡Te cambiaste al plan de Créditos IA!"]);
    vi.advanceTimersByTime(DURACION_AVISO_MS - 1);
    expect(vistos).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(vistos).toEqual(["¡Te cambiaste al plan de Créditos IA!", null]);
  });

  it("al desmontar se cancela el retiro (no toca un componente que ya no está)", () => {
    vi.useFakeTimers();
    const vistos: (string | null)[] = [];
    const cancelar = mostrarAvisoTemporal((t) => vistos.push(t), "ok");
    cancelar();
    vi.advanceTimersByTime(DURACION_AVISO_MS * 2);
    expect(vistos).toEqual(["ok"]);
  });
});
