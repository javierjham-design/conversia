-- AJUSTES DE LANZAMIENTO L1 (21-dic-2026) — CONVI TOMA LA INICIATIVA.
--
-- `convi_nudges`: cada propuesta que Convi le hace al dueño sin que se la pidan (el paso del montaje que
-- falta, la lectura de sus primeras conversaciones, la corrección de una respuesta que el juez marcó, el
-- cliente que espera, los créditos, el tope de IA, el resumen del lunes). La escribe el worker; la acción
-- guardada en `payload` corre en la API solo con el «sí» del dueño.
--
-- Lleva organization_id: `sql/setup.sql` le pone la política de tenant. Re-aplicar setup.sql después.
-- ADITIVA. Aplicar ANTES de mergear (el worker empieza a escribir en cuanto se despliega).
--
-- Reversa:
--   DROP TABLE IF EXISTS "convi_nudges";

-- CreateTable
CREATE TABLE "convi_nudges" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupe_key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "message_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "acted_at" TIMESTAMP(3),
    "acted_by_id" TEXT,

    CONSTRAINT "convi_nudges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "convi_nudges_organization_id_status_idx" ON "convi_nudges"("organization_id", "status");

-- CreateIndex
CREATE INDEX "convi_nudges_status_created_at_idx" ON "convi_nudges"("status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "convi_nudges_organization_id_dedupe_key_key" ON "convi_nudges"("organization_id", "dedupe_key");
