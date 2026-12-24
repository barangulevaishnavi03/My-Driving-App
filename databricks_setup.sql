-- Execute in Databricks SQL editor ONCE, before deploying.
-- This creates a new primary journal, without deleting or migrating any old backups.
CREATE SCHEMA IF NOT EXISTS main.my_driving;
CREATE TABLE IF NOT EXISTS main.my_driving.trip_journal (
    journal_id INT NOT NULL,
    revision BIGINT NOT NULL,
    payload_json STRING NOT NULL,
    updated_at TIMESTAMP NOT NULL
) USING DELTA;

MERGE INTO main.my_driving.trip_journal AS target
USING (SELECT 1 AS journal_id) AS source
ON target.journal_id = source.journal_id
WHEN NOT MATCHED THEN
    INSERT (journal_id, revision, payload_json, updated_at)
    VALUES (1, 0, '[]', current_timestamp());

SELECT journal_id, revision, size(from_json(payload_json, 'array<struct<id:string>>')) AS trip_count, updated_at
FROM main.my_driving.trip_journal
WHERE journal_id = 1;
