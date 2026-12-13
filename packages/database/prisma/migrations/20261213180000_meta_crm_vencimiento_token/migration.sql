-- TOKEN DE INSTAGRAM / MESSENGER: VENCIMIENTO, SALUD Y QUIÉN LO AUTORIZÓ (prelanzamiento, 12-dic-2026).
--
-- El callback guardaba el token sin vencimiento y, si el canje a larga duración fallaba, caía en
-- silencio al token corto de 1-2 h dejando la conexión «CONNECTED»: al vencer, cada respuesta del bot
-- fallaba mensaje a mensaje sin que nadie se enterara. Con estas columnas el worker puede avisar antes
-- de que venza y marcar la conexión caída cuando Meta la revoca.
--
-- ADITIVA: tres columnas opcionales sobre una tabla que ya existe. El código viejo las ignora, así que
-- se aplica ANTES de desplegar (una columna que el código espera y la base no tiene aborta la
-- transacción de `withTenant` entera). `meta_crm_connections` ya tiene `organization_id`: su RLS, su
-- política y los grants de `conversia_app` siguen valiendo; no hace falta re-aplicar `sql/setup.sql`.
--
-- Reversa:
--   ALTER TABLE "meta_crm_connections" DROP COLUMN "expires_at", DROP COLUMN "last_checked_at", DROP COLUMN "meta_user_id";

ALTER TABLE "meta_crm_connections" ADD COLUMN "expires_at" TIMESTAMP(3);
ALTER TABLE "meta_crm_connections" ADD COLUMN "last_checked_at" TIMESTAMP(3);
ALTER TABLE "meta_crm_connections" ADD COLUMN "meta_user_id" TEXT;
