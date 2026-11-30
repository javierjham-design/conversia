import { defineConfig } from "vitest/config";

/**
 * La API corría `vitest run` sin ninguna configuración, o sea con el plazo por defecto de
 * 5 segundos por prueba. El problema: la PRIMERA prueba de un archivo paga la recolección
 * del grafo de módulos (Nest + Prisma + @conversia/agents), y eso aquí tarda segundos —en
 * la pasada completa del 30-nov-2026, 814 s solo recolectando—. Dos pruebas de doble puro
 * (`assistant-context.spec.ts` y `convi-historial-api.spec.ts`) se iban a 8,5 s y 4,4 s y
 * reventaban por plazo en local mientras en CI pasaban: una de ellas quedaba a 600 ms del
 * límite, o sea parpadeando.
 *
 * Un suite que parpadea es un suite en el que nadie confía, y es así como un fallo de
 * verdad pasa por «ah, es el flaky de siempre». El plazo amplio no esconde nada: son
 * pruebas con dobles, sin red ni base, así que un cuelgue real sigue cayendo a los 30 s.
 */
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
