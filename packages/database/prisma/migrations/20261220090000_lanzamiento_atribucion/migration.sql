-- AJUSTES DE LANZAMIENTO L2 (19-dic-2026) — ATRIBUCIÓN DEL PAGO A LA CONVERSACIÓN Y COLA DE CONVERSIONES.
--
-- `attribution_refs`: el `ref` de 8 caracteres de cada conversación del bot vendedor, que viaja en sus
-- enlaces a /precios y /crear. Lleva organization_id (el tenant VENDEDOR), así que `sql/setup.sql` le
-- pone la política de tenant: re-aplicar setup.sql después de migrar.
--
-- `capi_outbox`: los eventos de conversión a Meta que no se pudieron mandar (sin credenciales por marca o
-- con Meta caído), en vez de perderse. De la PLATAFORMA: sin organization_id a propósito.
--
-- `organizations.acquisition`: el origen de la cuenta (ref, conversación, campaña) y su pago. Nullable:
-- ADD COLUMN sin valor por defecto es instantáneo, no reescribe la tabla.
--
-- ADITIVA. Aplicar ANTES de mergear (api y worker se despliegan solos al mergear).
--
-- Reversa:
--   ALTER TABLE "organizations" DROP COLUMN IF EXISTS "acquisition";
--   DROP TABLE IF EXISTS "capi_outbox";
--   DROP TABLE IF EXISTS "attribution_refs";

-- AlterTable
ALTER TABLE "organizations" ADD COLUMN "acquisition" JSONB;

-- CreateTable
CREATE TABLE "attribution_refs" (
    "ref" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "conversation_id" TEXT NOT NULL,
    "contact_id" TEXT,
    "campaign_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attribution_refs_pkey" PRIMARY KEY ("ref")
);

-- CreateIndex
CREATE INDEX "attribution_refs_organization_id_conversation_id_idx" ON "attribution_refs"("organization_id", "conversation_id");

-- CreateTable
CREATE TABLE "capi_outbox" (
    "id" TEXT NOT NULL,
    "event_key" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "job" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sent_at" TIMESTAMP(3),
    "claimed_at" TIMESTAMP(3),

    CONSTRAINT "capi_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "capi_outbox_event_key_key" ON "capi_outbox"("event_key");

-- CreateIndex
CREATE INDEX "capi_outbox_status_created_at_idx" ON "capi_outbox"("status", "created_at");
