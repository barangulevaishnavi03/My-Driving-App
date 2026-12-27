-- Run ONCE in Databricks before deploying the updated app.
-- If location_name already exists, skip the ALTER statement.
ALTER TABLE main.my_driving.trip_graph_events
ADD COLUMNS (location_name STRING);

-- Existing breaker and speed records are preserved.
DESCRIBE TABLE main.my_driving.trip_graph_events;
