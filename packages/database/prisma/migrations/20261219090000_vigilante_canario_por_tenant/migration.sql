-- VIGILANTE V3 (ADR-26, docs/DECISIONS.md) — CANARIO POR TENANT.
--
-- Cada 30 min el worker le hace a cada tenant con agente publicado y canal activo la pregunta trampa
-- del auto-QA (un servicio que no tiene) y guarda en la fila de la hora si respondió bien en TODAS
-- sus pasadas de la hora (una que falle deja la hora en false). NULL = el canario no corrió para ese
-- tenant en esa hora. La consolidación de métricas (V1) no toca esta columna: su upsert lista sus
-- propias columnas.
--
-- ADITIVA: una columna opcional sobre una tabla que ya existe y ya tiene RLS; no hace falta
-- re-aplicar sql/setup.sql. Aplicar ANTES de mergear.
--
-- Reversa:
--   ALTER TABLE "ops_metrics_hourly" DROP COLUMN "canary_ok";

ALTER TABLE "ops_metrics_hourly" ADD COLUMN "canary_ok" BOOLEAN;
