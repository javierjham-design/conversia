/**
 * ORDEN DE LA COLA DE EXCEPCIONES: lo más grave arriba y, dentro de cada gravedad, lo más nuevo.
 *
 * La consola lo pedía a la base con `orderBy: { severity: "desc" }`, pero `severity` es TEXTO: en
 * orden alfabético descendente queda `warning` > `info` > `critical`. O sea que justo lo crítico
 * —un cliente esperando a una persona, un bot sin saldo derivando todo a humano— salía AL FINAL.
 */
const RANGO: Record<string, number> = { critical: 0, warning: 1, info: 2 };

export function rangoDeGravedad(severity: string | null | undefined): number {
  return RANGO[severity ?? ""] ?? 3;
}

export function ordenarExcepciones<T extends { severity: string; createdAt: Date | string }>(filas: T[]): T[] {
  return [...filas].sort(
    (a, b) => rangoDeGravedad(a.severity) - rangoDeGravedad(b.severity) || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  );
}
