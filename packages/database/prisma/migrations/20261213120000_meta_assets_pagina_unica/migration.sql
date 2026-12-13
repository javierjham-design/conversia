-- UNA PÁGINA DE FACEBOOK O CUENTA DE INSTAGRAM, EN UNA SOLA ORGANIZACIÓN (prelanzamiento, 12-dic-2026).
--
-- `meta_assets` es único por (organization_id, kind, external_id): dos organizaciones podían
-- registrar la MISMA página, y el worker enrutaba sus mensajes a la que la base devolviera
-- primero. `connectPage` ahora lo rechaza con 409; este índice es el candado de la base para la
-- carrera de dos conexiones simultáneas que pasen las dos el chequeo.
--
-- PARCIAL a propósito: solo los activos HABILITADOS. Desconectar deja `enabled = false` (etapa 3)
-- y libera la página para otra organización sin borrar el historial. Los formularios de leads
-- (`lead_form`) quedan fuera: se cuelgan de su página.
--
-- ANTES de aplicarlo en producción: `node packages/database/scripts/meta-assets-duplicados.mjs`
-- (solo lee) tiene que decir 0 duplicados; si no, la creación del índice FALLA. Corrido el
-- 12-dic-2026: 5 activos habilitados, 0 duplicados.
--
-- La tabla es chica (una fila por página/cuenta conectada): el CREATE INDEX es instantáneo y no
-- hace falta CONCURRENTLY (que además no puede ir dentro de la transacción de la migración).
--
-- Reversa:
--   DROP INDEX IF EXISTS "meta_assets_pagina_unica";

CREATE UNIQUE INDEX "meta_assets_pagina_unica"
  ON "meta_assets" ("kind", "external_id")
  WHERE "kind" IN ('page', 'instagram') AND "enabled" = true;
