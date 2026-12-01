/**
 * LA FRONTERA DEL GO-LIVE DE CRÉDITOS: el instante que separa «esta cuenta nació cobrando
 * conversaciones» de «nació cobrando créditos».
 *
 * Existe por un defecto real que casi costó plata. `creditos-migrar-saldos.mjs` decide qué
 * organización le falta convertir por la AUSENCIA de un sello (`unit_migration`). Ese sello se
 * escribe al convertirla, y una cuenta creada DESPUÉS del go-live nunca se convirtió porque
 * nunca hizo falta: su saldo ya está en créditos. Sin frontera, esa cuenta se ve como «sin
 * convertir» para siempre, `creditos-golive.mjs` avisa de ella en cada corrida y aplicar la
 * conversión le multiplicaría por 10 un saldo que ya estaba en la unidad correcta.
 *
 * Pasó de verdad: el 1-dic-2026, con el catálogo v3, el go-live avisó de
 * `laboratorio-dental-ayen` —creada el 13-nov, cuatro días después del go-live del 9-nov, con
 * sus 200 créditos de regalo de la prueba— como si le faltara convertir 200 conversaciones a
 * 2.000 créditos. Diez veces el saldo que le corresponde, recomendado por el propio script.
 */

export const CLAVE_GOLIVE = "aiCreditsGoLiveAt";

/**
 * Cuándo se encendió el cobro por créditos, o `null` si no hay forma de saberlo.
 *
 * Primero la fila de ajustes. Si no está —la instalación encendió antes de que esta fila
 * existiera—, el **último sello de conversión de saldos** es el día del encendido: la
 * conversión se corre junto con el go-live, así que esa fecha es la frontera real. Es lo que
 * hace que el arreglo valga también para producción, donde el go-live fue el 9-nov y nadie
 * dejó la fecha escrita.
 */
export async function fechaDelGoLive(prisma) {
  const fila = await prisma.platformSetting.findUnique({ where: { key: CLAVE_GOLIVE } }).catch(() => null);
  if (fila?.value) {
    const crudo = (() => {
      try {
        const j = JSON.parse(fila.value);
        return typeof j === "string" ? j : j?.at;
      } catch {
        return fila.value;
      }
    })();
    const d = new Date(String(crudo ?? ""));
    if (!Number.isNaN(d.getTime())) return d;
  }
  const sello = await prisma.conversationCreditLedger
    .findFirst({ where: { refType: "unit_migration" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } })
    .catch(() => null);
  return sello?.createdAt ?? null;
}

/**
 * ¿Esta organización nació ya cobrando créditos?
 *
 * Sin frontera conocida se responde `false`: preferimos que el operador vea la organización en
 * el ensayo y decida, antes que saltárnosla en silencio y dejar un saldo sin convertir.
 *
 * Queda un hueco angosto a propósito: una cuenta creada ENTRE el momento en que se encendió el
 * cobro y el momento en que se corrió la conversión de saldos cae del lado viejo de la frontera
 * y aparece en el ensayo. Son minutos, el ensayo lo muestra con nombre y apellido, y cerrarlo
 * exigiría una fecha más fina de la que hay. Equivocarse hacia «mostrarlo» es lo barato.
 */
export function naceEnCreditos(creadaEn, frontera) {
  if (!frontera || !creadaEn) return false;
  return creadaEn.getTime() > frontera.getTime();
}

/**
 * QUÉ HACER CON UNA ORGANIZACIÓN. Es la decisión completa, en un solo lugar.
 *
 * Vive acá y no dentro de cada script porque los dos la necesitan igual —`creditos-golive.mjs`
 * para contar de cuántas avisar y `creditos-migrar-saldos.mjs` para decidir a cuáles tocar— y
 * dos copias de la misma regla es como se llega a que el aviso recomiende lo que la conversión
 * no debe hacer. Devolver un motivo en vez de un booleano es lo que permite que el ensayo diga
 * POR QUÉ se salta cada una: «se salta» sin razón es indistinguible de un error.
 *
 *   sin_saldo         → no hay nada que convertir.
 *   ya_migrada        → tiene el sello; se convirtió en su momento.
 *   nace_en_creditos  → creada después del go-live: su saldo ya está en la unidad correcta.
 *   convertir         → saldo en conversaciones, de verdad pendiente.
 */
export function decidirOrg({ creadaEn, frontera, selladaEn, saldoVigente, graciaUsada }) {
  if ((saldoVigente ?? 0) <= 0 && (graciaUsada ?? 0) <= 0) return "sin_saldo";
  if (selladaEn) return "ya_migrada";
  if (naceEnCreditos(creadaEn, frontera)) return "nace_en_creditos";
  return "convertir";
}
