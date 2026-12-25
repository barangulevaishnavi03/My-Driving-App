-- Run once in Databricks SQL Editor; safe to rerun. Does not modify trip_journal.
CREATE SCHEMA IF NOT EXISTS main.my_driving;

CREATE TABLE IF NOT EXISTS main.my_driving.live_trip_locations (
  trip_id STRING NOT NULL,
  route_key STRING NOT NULL,
  route_name STRING NOT NULL,
  started_at TIMESTAMP NOT NULL,
  minute_index BIGINT NOT NULL,
  captured_at TIMESTAMP NOT NULL,
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  accuracy_m DOUBLE NOT NULL,
  speed_kmh DOUBLE,
  received_at TIMESTAMP NOT NULL
) USING DELTA;

CREATE TABLE IF NOT EXISTS main.my_driving.route_alarms (
  alarm_id STRING NOT NULL,
  route_key STRING NOT NULL,
  route_name STRING NOT NULL,
  alarm_name STRING NOT NULL,
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  radius_km DOUBLE NOT NULL,
  enabled BOOLEAN NOT NULL,
  created_at TIMESTAMP NOT NULL
) USING DELTA;

CREATE TABLE IF NOT EXISTS main.my_driving.alarm_logs (
  trip_id STRING NOT NULL,
  alarm_id STRING NOT NULL,
  route_key STRING NOT NULL,
  route_name STRING NOT NULL,
  alarm_name STRING NOT NULL,
  radius_km DOUBLE NOT NULL,
  distance_km DOUBLE NOT NULL,
  captured_at TIMESTAMP NOT NULL,
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  accuracy_m DOUBLE NOT NULL,
  alarm_latitude DOUBLE NOT NULL,
  alarm_longitude DOUBLE NOT NULL,
  received_at TIMESTAMP NOT NULL
) USING DELTA;

-- If the existing Render service principal does not inherit permissions on
-- these new tables, replace <service-principal-application-id> and uncomment:
-- GRANT SELECT, MODIFY ON TABLE main.my_driving.live_trip_locations TO `<service-principal-application-id>`;
-- GRANT SELECT, MODIFY ON TABLE main.my_driving.route_alarms TO `<service-principal-application-id>`;
-- GRANT SELECT, MODIFY ON TABLE main.my_driving.alarm_logs TO `<service-principal-application-id>`;

-- Verification queries:
SELECT * FROM main.my_driving.live_trip_locations ORDER BY captured_at DESC LIMIT 100;
SELECT * FROM main.my_driving.route_alarms ORDER BY created_at DESC LIMIT 100;
SELECT * FROM main.my_driving.alarm_logs ORDER BY captured_at DESC LIMIT 100;
