#!/usr/bin/env node
/**
 * VIGILANCIA DE PRELANZAMIENTO (dic-2026). **Solo lee.**
 *
 * Las etapas 1, 2 y 5 del prelanzamiento dejaron tres alarmas en `platform_exceptions` que NO
 * tienen que sonar en producción salvo por una falla de verdad:
 *
 *   - `modelo_sin_peso_de_credito` (crítica): un agente respondió con un modelo que la política
 *     de Créditos IA no conoce. El cobro ya usa el peso de respaldo, pero el modelo hay que
 *     agregarlo a la política o sacarlo del agente.                                    → ROJO
 *   - `activo_meta_duplicado` (crítica): una página o un Instagram habilitado en dos
 *     organizaciones. El índice único lo impide, así que si aparece algo se lo saltó.   → ROJO
 *   - `meta_crm_token_invalido`: Meta rechazó el token de una conexión (el cliente cambió la
 *     contraseña o quitó el permiso). Al cliente ya se le avisó; acá solo se cuenta.    → AVISO
 *
 * Y el estado actual: conexiones de Meta CRM en `ERROR` y canales de Instagram/Messenger en
 * `error` (AVISO: es un cliente que tiene que reconectar, no un defecto, pero si sube de golpe
 * es que algo nuestro rompió los tokens).
 *
 * Imprime SOLO conteos, nunca organizaciones ni ids: corre en GitHub Actions de un repositorio
 * público, y sus logs los lee cualquiera. El detalle está en `/platform` → Excepciones.
 *
 *   # producción (solo lectura), últimas 24 h:
 *   railway run -s Postgres -- bash -c 'cd packages/database && \
 *     DATABASE_URL="$DATABASE_PUBLIC_URL" HORAS=24 node scripts/vigilancia-prelanzamiento.mjs'
 *
 * `HORAS` (24 por defecto) o `DESDE` (instante ISO, manda sobre `HORAS`) fijan la ventana.
 * Sale con 0 si no sonó ninguna alarma ROJA, con 2 si sonó alguna y con 1 si falló.
 * La última línea es `VIGILANCIA_JSON {…}` para que la lea una máquina (la ola e8 del stack sim).
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const ROJAS = ["modelo_sin_peso_de_credito", "activo_meta_duplicado"];
const AVISOS = ["meta_crm_token_invalido"];

function desde() {
  if (process.env.DESDE) {
    const d = new Date(process.env.DESDE);
    if (Number.isNaN(d.getTime())) throw new Error(`DESDE no es un instante válido: ${process.env.DESDE}`);
    return d;
  }
  const horas = Number(process.env.HORAS ?? 24);
  if (!Number.isFinite(horas) || horas <= 0) throw new Error(`HORAS tiene que ser un número positivo: ${process.env.HORAS}`);
  return new Date(Date.now() - horas * 3_600_000);
}

async function main() {
  const inicio = desde();
  const tipos = [...ROJAS, ...AVISOS];
  const filas = await prisma.$queryRawUnsafe(
    `SELECT type, count(*)::int AS n FROM platform_exceptions WHERE type = ANY($1::text[]) AND created_at >= $2 GROUP BY type`,
    tipos,
    inicio,
  );
  const excepciones = Object.fromEntries(tipos.map((t) => [t, 0]));
  for (const f of filas) excepciones[f.type] = f.n;

  const [conexiones] = await prisma.$queryRawUnsafe(
    `SELECT count(*) FILTER (WHERE status = 'ERROR')::int AS en_error,
            count(*) FILTER (WHERE status = 'ERROR' AND updated_at >= $1)::int AS nuevas_en_error
       FROM meta_crm_connections`,
    inicio,
  );
  const [canales] = await prisma.$queryRawUnsafe(
    `SELECT count(*)::int AS n FROM channel_connections WHERE type IN ('INSTAGRAM', 'MESSENGER') AND status = 'error'`,
  );

  const rojas = ROJAS.filter((t) => excepciones[t] > 0);
  console.log(`══ VIGILANCIA DE PRELANZAMIENTO (solo lectura) · desde ${inicio.toISOString().slice(0, 16).replace("T", " ")} UTC ══`);
  for (const t of ROJAS) console.log(`   ${excepciones[t] > 0 ? "✖ ROJO " : "✔      "} ${t}: ${excepciones[t]}`);
  for (const t of AVISOS) console.log(`   ${excepciones[t] > 0 ? "⚠ AVISO" : "✔      "} ${t}: ${excepciones[t]}`);
  console.log(`   ${conexiones.en_error > 0 ? "⚠ AVISO" : "✔      "} conexiones de Meta CRM en ERROR: ${conexiones.en_error} (${conexiones.nuevas_en_error} en la ventana)`);
  console.log(`   ${canales.n > 0 ? "⚠ AVISO" : "✔      "} canales de Instagram/Messenger en error: ${canales.n}`);
  console.log(
    rojas.length
      ? `\n✖ Sonó ${rojas.join(" y ")}. El detalle está en /platform → Excepciones; no se imprime acá porque estos logs son públicos.`
      : "\n✔ Ninguna alarma roja en la ventana.",
  );
  console.log(
    `VIGILANCIA_JSON ${JSON.stringify({ desde: inicio.toISOString(), excepciones, conexionesEnError: conexiones.en_error, conexionesNuevasEnError: conexiones.nuevas_en_error, canalesEnError: canales.n, rojas })}`,
  );
  return rojas.length ? 2 : 0;
}

main()
  .then((codigo) => {
    process.exitCode = codigo;
  })
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
