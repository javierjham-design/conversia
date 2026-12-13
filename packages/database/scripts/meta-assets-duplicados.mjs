#!/usr/bin/env node
/**
 * PÁGINAS DE FACEBOOK / CUENTAS DE INSTAGRAM CONECTADAS A MÁS DE UNA ORGANIZACIÓN. **Solo lee.**
 *
 * `meta_assets` era único por (organización, tipo, id externo): dos organizaciones podían
 * registrar la MISMA página, y los mensajes de esa página iban a la que la base devolviera
 * primero. La migración `meta_assets_pagina_unica` agrega un índice único parcial sobre
 * (tipo, id externo) para las páginas e Instagram HABILITADOS, y no puede fallar en producción:
 * este script se corre ANTES y lista lo que la haría fallar.
 *
 * Si encuentra duplicados se resuelven A MANO con el dueño: se conserva la organización con
 * mensajes más recientes, se pone `enabled = false` en las otras y se les avisa. Este script no
 * escribe nada.
 *
 *   # producción (solo lectura):
 *   railway run -s Postgres -- bash -c 'cd packages/database && \
 *     DATABASE_URL="$DATABASE_PUBLIC_URL" node scripts/meta-assets-duplicados.mjs'
 *
 * Sale con 0 si no hay duplicados, con 2 si los hay (para colgarlo de un chequeo) y con 1 si falló.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const filas = await prisma.$queryRawUnsafe(`
    WITH dup AS (
      SELECT kind, external_id
        FROM meta_assets
       WHERE kind IN ('page', 'instagram') AND enabled = true
       GROUP BY kind, external_id
      HAVING count(DISTINCT organization_id) > 1
    )
    SELECT a.kind, a.external_id, a.organization_id, o.slug, o.name, a.name AS activo, a.created_at,
           (SELECT max(c.last_message_at)
              FROM conversations c
              JOIN channel_connections ch ON ch.id = c.channel_connection_id
             WHERE c.organization_id = a.organization_id
               AND ch.type IN ('MESSENGER', 'INSTAGRAM')
               AND (ch.config->>'pageId' = a.external_id OR ch.config->>'igId' = a.external_id)) AS ultima_actividad
      FROM meta_assets a
      JOIN dup d ON d.kind = a.kind AND d.external_id = a.external_id
      JOIN organizations o ON o.id = a.organization_id
     WHERE a.enabled = true
     ORDER BY a.kind, a.external_id, ultima_actividad DESC NULLS LAST`);

  const total = await prisma.$queryRawUnsafe(`SELECT count(*)::int AS n FROM meta_assets WHERE kind IN ('page','instagram') AND enabled = true`);
  console.log("══ PÁGINAS / INSTAGRAM EN MÁS DE UNA ORGANIZACIÓN (solo lectura) ══");
  console.log(`   activos page/instagram habilitados: ${total[0]?.n ?? 0}`);

  if (filas.length === 0) {
    console.log("\n✔ 0 duplicados: la migración del índice único se puede aplicar.");
    return 0;
  }
  const grupos = new Map();
  for (const f of filas) {
    const k = `${f.kind} ${f.external_id}`;
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(f);
  }
  console.log(`\n✖ ${grupos.size} duplicado(s). NO aplicar la migración hasta resolverlos con el dueño:\n`);
  for (const [k, orgs] of grupos) {
    console.log(`   ${k}`);
    orgs.forEach((f, i) => {
      const cuando = f.ultima_actividad ? new Date(f.ultima_actividad).toISOString().slice(0, 16).replace("T", " ") : "sin mensajes";
      console.log(`     ${i === 0 ? "→ conservar" : "  apagar   "} org ${f.slug} («${f.name}») · activo «${f.activo ?? "-"}» · última actividad ${cuando}`);
    });
  }
  console.log("\n   Resolución: se conserva la org con mensajes más recientes (→), se pone enabled = false en las otras y se les avisa.");
  return 2;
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
