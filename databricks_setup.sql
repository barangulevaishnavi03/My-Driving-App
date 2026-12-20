-- Replace the three identifiers with YOUR existing catalog, schema and table.
-- Run in your own Databricks SQL warehouse before connecting the app.
CREATE TABLE IF NOT EXISTS main.my_driving.trip_backups (
  backup_id STRING,
  created_at STRING,
  trip_count INT,
  payload_json STRING
) USING DELTA;
-- Use a dedicated private table per personal journal. Grant the chosen service principal
-- USE CATALOG, USE SCHEMA, SELECT and MODIFY on the appropriate objects and warehouse access.
