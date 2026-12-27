-- Run once in Databricks before deploying the Graphical Analysis update.
-- No changes to the existing GPS tables or trip journal.
CREATE TABLE IF NOT EXISTS main.my_driving.trip_graph_events (
  trip_id STRING NOT NULL,
  event_id STRING NOT NULL,
  event_type STRING NOT NULL,
  route_key STRING NOT NULL,
  route_name STRING NOT NULL,
  started_at TIMESTAMP NOT NULL,
  event_at TIMESTAMP NOT NULL,
  segment_started_at TIMESTAMP NOT NULL,
  breaker_level INT,
  speed_kmh DOUBLE,
  latitude DOUBLE,
  longitude DOUBLE,
  accuracy_m DOUBLE,
  fix_at TIMESTAMP,
  received_at TIMESTAMP NOT NULL
) USING DELTA;

-- Same application ID as the previous active_trip_setup.sql; verify it
-- matches your MyDrivingApp-Render service principal before running.
GRANT SELECT, MODIFY ON TABLE main.my_driving.trip_graph_events
TO `175ac863-0052-495d-a92e-957fe11e4d67`;

SHOW TABLES IN main.my_driving LIKE 'trip_graph_events';
