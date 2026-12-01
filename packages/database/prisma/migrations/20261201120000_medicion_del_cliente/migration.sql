-- MEDICIÓN DEL CLIENTE — que cada negocio conecte SU Pixel y SU conjunto de datos.
--
-- Hasta ahora el panel de Conversia no tenía dónde hacerlo: los endpoints existían (venían de
-- TuBot) pero sin pantalla, y del token solo había el del dataset del CRM. Para cualquier otro
-- evento el worker caía al token de NUESTRA app, que sobre el conjunto de datos de un cliente
-- Meta rechaza siempre.
--
-- ADITIVA: dos columnas opcionales sobre una tabla que ya existe. El código viejo las ignora,
-- así que se aplica ANTES de desplegar (una columna que el código espera y la base no tiene
-- aborta la transacción de `withTenant` entera y devuelve 500 en cascada).
--
-- `meta_event_mappings` ya tiene `organization_id`, así que su RLS, su FORCE, su política
-- `tenant_isolation` y los grants de `conversia_app` siguen valiendo tal cual: agregar columnas
-- no toca nada de eso. No hace falta re-aplicar `sql/setup.sql`.
--
-- Reversa:
--   ALTER TABLE "meta_event_mappings" DROP COLUMN "pixel_id", DROP COLUMN "dataset_credential_id";

-- El Pixel del NAVEGADOR, para el mini-sitio público del negocio. Casi siempre es el mismo
-- número que `dataset_id` —en Meta hoy el Pixel y el conjunto de datos son la misma cosa—, pero
-- se guarda aparte porque `dataset_id` puede ser un dataset de WhatsApp, sin página web detrás,
-- y entonces no sirve en el navegador. Vacío = el mini-sitio no mide. Es dato PÚBLICO.
ALTER TABLE "meta_event_mappings" ADD COLUMN IF NOT EXISTS "pixel_id" TEXT;

-- Token propio del conjunto de datos general. Apunta a `integration_credentials`, donde el
-- valor vive CIFRADO: acá solo queda el id, igual que `crm_dataset_credential_id`.
ALTER TABLE "meta_event_mappings" ADD COLUMN IF NOT EXISTS "dataset_credential_id" TEXT;
