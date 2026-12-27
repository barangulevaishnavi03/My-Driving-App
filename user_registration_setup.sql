-- Run once before deploying the registration update.
CREATE TABLE IF NOT EXISTS main.my_driving.user_registrations (
  device_id STRING NOT NULL,
  full_name STRING NOT NULL,
  mobile_number STRING NOT NULL,
  city STRING NOT NULL,
  registered_at TIMESTAMP NOT NULL
) USING DELTA;

-- Verify this matches your existing MyDrivingApp-Render service principal.
GRANT SELECT, MODIFY ON TABLE main.my_driving.user_registrations
TO `175ac863-0052-495d-a92e-957fe11e4d67`;

-- The following includes personal information. Run only as an authorized administrator.
SET TIME ZONE 'Asia/Kolkata';
SELECT full_name, mobile_number, city,
  date_format(registered_at,'dd-MM-yyyy hh:mm:ss a') AS registered_at_IST
FROM main.my_driving.user_registrations
ORDER BY registered_at DESC;
