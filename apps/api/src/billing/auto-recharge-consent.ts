/**
 * CRE 2 (§6) — CONSENTIMIENTO de la recarga automática.
 *
 * Activarla es autorizarnos a cobrarle a su tarjeta sin que vuelva a apretar nada, así que
 * la autorización se guarda con fecha y usuario. La regla está acá, separada del
 * controlador, porque es la que decide si un cobro futuro es legítimo: merece su test.
 *
 * Criterios:
 *  - Para activar hace falta consentimiento: el de ahora, o uno ya registrado antes (no se
 *    le pide dos veces a quien solo está ajustando el umbral).
 *  - Al desactivar se BORRA: volver a encenderla exige aceptar de nuevo. Si se conservara,
 *    un "activar" accidental meses después cobraría con un permiso viejo.
 *  - Al SUBIR el tope, el consentimiento de ESTA petición reemplaza al anterior y queda con su
 *    propia fecha (12-dic-2026): el viejo autorizaba menos plata, así que no es el que respalda
 *    los cobros que vienen. Que subir exija consentir lo valida `revisarTope`.
 */
export function resolveConsent(input: {
  enabled: boolean;
  /** `consentAt` que ya estaba guardado, si había. */
  previo: unknown;
  /** La casilla que vino en esta petición. */
  consent?: boolean;
  /** ¿Esta petición SUBE el tope guardado? Entonces el consentimiento se renueva. */
  subeElTope?: boolean;
  now?: Date;
}): string | null {
  if (!input.enabled) return null;
  if (input.subeElTope && input.consent) return (input.now ?? new Date()).toISOString();
  const previo = typeof input.previo === "string" && input.previo.trim() ? input.previo : null;
  if (previo) return previo;
  return input.consent ? (input.now ?? new Date()).toISOString() : null;
}
