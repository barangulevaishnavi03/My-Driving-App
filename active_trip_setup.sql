-- New per-browser/device checkpoint table. Existing completed trips and GPS logs are unchanged.
CREATE TABLE IF NOT EXISTS main.my_driving.active_trip_sessions (
  device_id STRING NOT NULL,
  trip_id STRING NOT NULL,
  route_name STRING NOT NULL,
  started_at TIMESTAMP NOT NULL,
  phase STRING NOT NULL,
  checkpoint_version BIGINT NOT NULL,
  checkpoint_json STRING NOT NULL,
  updated_at TIMESTAMP NOT NULL
) USING DELTA;

-- Verify this is still your MyDrivingApp-Render application ID.
GRANT SELECT, MODIFY ON TABLE main.my_driving.active_trip_sessions
TO `175ac863-0052-495d-a92e-957fe11e4d67`;

SET TIME ZONE 'Asia/Kolkata';
SELECT trip_id, route_name, phase,
       DATE_FORMAT(started_at, 'dd-MM-yyyy hh:mm:ss a') AS started_IST,
       DATE_FORMAT(updated_at, 'dd-MM-yyyy hh:mm:ss a') AS last_checkpoint_IST,
       checkpoint_version
FROM main.my_driving.active_trip_sessions
ORDER BY updated_at DESC;
