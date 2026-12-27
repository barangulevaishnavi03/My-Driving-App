-- Run before deploying the GPS reliability update. Existing tables are unchanged.
CREATE TABLE IF NOT EXISTS main.my_driving.gps_capture_logs (
  trip_id STRING NOT NULL,
  route_key STRING NOT NULL,
  route_name STRING NOT NULL,
  started_at TIMESTAMP NOT NULL,
  minute_index BIGINT NOT NULL,
  capture_status STRING NOT NULL,
  reason STRING NOT NULL,
  observed_at TIMESTAMP NOT NULL,
  received_at TIMESTAMP NOT NULL
) USING DELTA;

-- Replace the principal ID if necessary. This is the application ID from
-- the original MyDrivingApp-Render configuration, not an OAuth secret.
GRANT SELECT, MODIFY ON TABLE main.my_driving.gps_capture_logs
TO `175ac863-0052-495d-a92e-957fe11e4d67`;

-- Read-only report (successful samples remain in live_trip_locations).
SET TIME ZONE 'Asia/Kolkata';
SELECT trip_id, route_name, minute_index, capture_status, reason,
       DATE_FORMAT(observed_at, 'dd-MM-yyyy hh:mm:ss a') AS checked_at_IST
FROM main.my_driving.gps_capture_logs
ORDER BY observed_at DESC, minute_index DESC LIMIT 100;
