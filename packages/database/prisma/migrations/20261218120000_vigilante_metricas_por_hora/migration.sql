-- VIGILANTE V1 (ADR-26, docs/DECISIONS.md) — MÉTRICAS POR HORA.
--
-- El worker consolida cada 5 min la hora en curso y la anterior en `ops_metrics_hourly`: entrantes,
-- respuestas del bot y de humanos, mediana del tiempo de respuesta, envíos fallidos, costo de IA por
-- organización, y en la fila de PLATAFORMA (organization_id NULL) además los 5xx de la API y los jobs
-- fallidos, que no son de ninguna organización.
--
-- El único compuesto (hour, organization_id) no deduplica la fila de plataforma: en Postgres dos NULL
-- son distintos. Por eso va además un único PARCIAL sobre `hour` cuando la organización es NULL (el
-- mismo recurso que `meta_assets_pagina_unica`): el `INSERT … ON CONFLICT` del worker apunta a uno u
-- otro según la fila.
--
-- `messages_created_at_idx`: la consolidación y la muestra del juez (V2) leen por fecha ENTRE
-- organizaciones, y el índice que había empieza por la organización. En producción la tabla tenía
-- ~57 mil filas el 18-dic-2026: el CREATE INDEX tarda menos de un segundo y no hace falta CONCURRENTLY
-- (que además no puede ir dentro de la transacción de la migración).
--
-- ADITIVA: una tabla nueva y un índice. El código viejo no las mira. La tabla lleva `organization_id`,
-- así que DESPUÉS de esta migración hay que re-aplicar `sql/setup.sql` (RLS, política y FK). El worker
-- y la consola la leen con el cliente admin; un tenant no ve ni la fila de plataforma ni la de otro.
--
-- Reversa:
--   DROP TABLE IF EXISTS "ops_metrics_hourly";
--   DROP INDEX IF EXISTS "messages_created_at_idx";

-- CreateTable
CREATE TABLE "ops_metrics_hourly" (
    "id" TEXT NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "organization_id" TEXT,
    "inbound" INTEGER NOT NULL DEFAULT 0,
    "bot_replied" INTEGER NOT NULL DEFAULT 0,
    "human_replied" INTEGER NOT NULL DEFAULT 0,
    "p50_reply_ms" INTEGER,
    "send_failed" INTEGER NOT NULL DEFAULT 0,
    "api_5xx" INTEGER NOT NULL DEFAULT 0,
    "jobs_failed" INTEGER NOT NULL DEFAULT 0,
    "ai_cost_usd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ops_metrics_hourly_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ops_metrics_hourly_organization_id_hour_idx" ON "ops_metrics_hourly"("organization_id", "hour");

-- CreateIndex
CREATE UNIQUE INDEX "ops_metrics_hourly_hour_organization_id_key" ON "ops_metrics_hourly"("hour", "organization_id");

-- La fila de plataforma, una por hora (ver arriba).
CREATE UNIQUE INDEX "ops_metrics_hourly_plataforma_key" ON "ops_metrics_hourly"("hour") WHERE "organization_id" IS NULL;

-- CreateIndex
CREATE INDEX "messages_created_at_idx" ON "messages"("created_at");
