"""Authenticated Databricks route alarms and foreground GPS-event storage."""
from datetime import datetime, timezone
from hashlib import sha256
from math import acos, asin, cos, radians, sin, sqrt, isfinite
from threading import Lock
from urllib.parse import parse_qs, urlsplit
import json
import re

MAX_ALARMS = 100
MAX_MINUTES = 14 * 24 * 60
WRITE_LOCK = Lock()  # Serializes this Render process's idempotent writes.

class RouteError(ValueError):
    pass

def route_identity(value):
    if not isinstance(value, str) or len(value) > 120:
        raise RouteError("Enter a route name of up to 120 characters.")
    label = " ".join(value.split())
    if not label:
        return "unassigned", "Unassigned"
    aliases = {"dab": "dharmabad", "dharmabad": "dharmabad", "hyd": "hyderabad", "hyderabad": "hyderabad"}
    ends = re.split(r"\s+to\s+|\s*[↔→-]\s*", label.casefold())
    if len(ends) == 2 and {aliases.get(x) for x in ends} == {"dharmabad", "hyderabad"}:
        return "dharmabad-hyderabad", "Dharmabad to Hyderabad"
    if not re.fullmatch(r"[\w .,&()/'↔→-]+", label):
        raise RouteError("Use a simple route name, such as Dharmabad to Hyderabad.")
    return "custom-" + sha256(label.casefold().encode()).hexdigest()[:32], label

def number(v, lo, hi, name):
    if type(v) not in (int, float) or not isfinite(v) or not lo <= v <= hi:
        raise RouteError("Invalid " + name + ".")
    return float(v)

def timestamp(value, name):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", value):
        raise RouteError("Invalid " + name + ".")
    try:
        return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError:
        raise RouteError("Invalid " + name + ".") from None

def identifier(value, name):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", value):
        raise RouteError("Invalid " + name + ".")
    return value

def km_between(lat, lon, target_lat, target_lon):
    a, b = radians(lat), radians(target_lat)
    h = sin((b-a)/2)**2 + cos(a)*cos(b)*sin(radians(target_lon-lon)/2)**2
    return 6371.0088 * 2 * asin(sqrt(min(1, max(0, h))))

def tables(journal):
    # journal_table() already returns validated, quoted catalog.schema.table.
    if not re.fullmatch(r"`[A-Za-z_][A-Za-z0-9_]*`\.`[A-Za-z_][A-Za-z0-9_]*`\.`[A-Za-z_][A-Za-z0-9_]*`", journal):
        raise RouteError("Invalid configured journal table.")
    prefix = journal.rsplit(".", 1)[0]
    return {k: prefix + ".`" + k + "`" for k in ("live_trip_locations", "route_alarms", "alarm_logs")}

def rows_for_route(cur, names, key):
    cur.execute(f"""SELECT alarm_id, alarm_name, latitude, longitude, radius_km
      FROM {names['route_alarms']} WHERE route_key=? AND enabled=true
      ORDER BY alarm_name, radius_km, alarm_id LIMIT {MAX_ALARMS}""", (key,))
    return [{"id":r[0], "name":r[1], "latitude":float(r[2]), "longitude":float(r[3]), "radiusKm":float(r[4])}
            for r in cur.fetchall()]

def view_route(cur, names, key, label):
    alarms = rows_for_route(cur, names, key)
    cur.execute(f"""SELECT trip_id, alarm_id, alarm_name, radius_km, distance_km,
      unix_millis(captured_at)
      FROM {names['alarm_logs']} WHERE route_key=? ORDER BY captured_at DESC LIMIT 30""", (key,))
    logs = [{"tripId":r[0], "alarmId":r[1], "name":r[2], "radiusKm":float(r[3]),
             "distanceKm":float(r[4]), "capturedAtMs":int(r[5])} for r in cur.fetchall()]
    return {"routeKey":key, "routeName":label, "alarms":alarms, "logs":logs}

def add_alarm(cur, names, body):
    key, label = route_identity(body.get("route", ""))
    if key == "unassigned":
        raise RouteError("Enter a named route before adding alarms.")
    name = body.get("name")
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 80:
        raise RouteError("Enter an alarm name of up to 80 characters.")
    name = name.strip()
    lat = number(body.get("latitude"), -90, 90, "alarm latitude")
    lon = number(body.get("longitude"), -180, 180, "alarm longitude")
    radius = number(body.get("radiusKm"), 1, 5, "alarm radius")
    if radius not in (1, 5):
        raise RouteError("Alarm radius must be 1 or 5 km.")
    # The same submitted definition has the same ID, including after network retries.
    alarm_id = sha256(json.dumps([key,name,lat,lon,radius], separators=(",",":")).encode()).hexdigest()
    old = rows_for_route(cur, names, key)
    if len(old) >= MAX_ALARMS and not any(a["id"] == alarm_id for a in old):
        raise RouteError("Maximum 100 enabled alarms per route.")
    table = names["route_alarms"]
    cur.execute(f"""MERGE INTO {table} AS target
      USING (SELECT ? AS alarm_id, ? AS route_key, ? AS route_name, ? AS alarm_name,
        CAST(? AS DOUBLE) AS latitude, CAST(? AS DOUBLE) AS longitude,
        CAST(? AS DOUBLE) AS radius_km) AS source
      ON target.alarm_id=source.alarm_id
      WHEN MATCHED THEN UPDATE SET enabled=true
      WHEN NOT MATCHED THEN INSERT
      (alarm_id,route_key,route_name,alarm_name,latitude,longitude,radius_km,enabled,created_at)
      VALUES (source.alarm_id,source.route_key,source.route_name,source.alarm_name,
        source.latitude,source.longitude,source.radius_km,true,current_timestamp())""",
      (alarm_id,key,label,name,lat,lon,radius))
    return view_route(cur,names,key,label)

def disable_alarm(cur, names, body):
    key,label = route_identity(body.get("route",""))
    alarm_id = identifier(body.get("alarmId"), "alarm ID")
    cur.execute(f"UPDATE {names['route_alarms']} SET enabled=false WHERE alarm_id=? AND route_key=?", (alarm_id,key))
    return view_route(cur,names,key,label)

def parse_event(body):
    key,label = route_identity(body.get("route",""))
    tid = identifier(body.get("tripId"), "trip ID")
    start = timestamp(body.get("startedAt"), "trip start")
    fix = body.get("point")
    if not isinstance(fix,dict):
        raise RouteError("GPS point required.")
    at = timestamp(fix.get("capturedAt"), "GPS capture time")
    elapsed = (at-start).total_seconds()
    if elapsed < 0 or elapsed >= MAX_MINUTES*60:
        raise RouteError("GPS point is outside the trip time window.")
    minute = int(elapsed//60)
    lat = number(fix.get("latitude"), -90, 90, "latitude")
    lon = number(fix.get("longitude"), -180, 180, "longitude")
    accuracy = number(fix.get("accuracyM"), 0, 100, "GPS accuracy")
    speed = fix.get("speedKmh")
    if speed is not None:
        speed = number(speed,0,250,"GPS speed")
    ids = body.get("alarmIds",[])
    sample = body.get("saveLocation")
    if type(sample) is not bool or not isinstance(ids,list) or len(ids)>MAX_ALARMS:
        raise RouteError("Invalid event details.")
    ids = list(dict.fromkeys(identifier(x,"alarm ID") for x in ids))
    if not sample and not ids:
        raise RouteError("No location sample or alarm event.")
    return key,label,tid,body["startedAt"],fix["capturedAt"],minute,lat,lon,accuracy,speed,sample,ids

def save_event(cur, names, body):
    key,label,tid,start,at,minute,lat,lon,accuracy,speed,sample,ids = parse_event(body)
    if sample:
        cur.execute(f"""MERGE INTO {names['live_trip_locations']} AS target
          USING (SELECT ? AS trip_id, ? AS route_key, ? AS route_name,
            CAST(? AS TIMESTAMP) AS started_at, CAST(? AS BIGINT) AS minute_index,
            CAST(? AS TIMESTAMP) AS captured_at, CAST(? AS DOUBLE) AS latitude,
            CAST(? AS DOUBLE) AS longitude, CAST(? AS DOUBLE) AS accuracy_m,
            CAST(? AS DOUBLE) AS speed_kmh) AS source
          ON target.trip_id=source.trip_id AND target.minute_index=source.minute_index
          WHEN NOT MATCHED THEN INSERT
          (trip_id,route_key,route_name,started_at,minute_index,captured_at,latitude,
           longitude,accuracy_m,speed_kmh,received_at)
          VALUES (source.trip_id,source.route_key,source.route_name,source.started_at,
           source.minute_index,source.captured_at,source.latitude,source.longitude,
           source.accuracy_m,source.speed_kmh,current_timestamp())""",
           (tid,key,label,start,minute,at,lat,lon,accuracy,speed))
    recorded, rejected = [], []
    if ids:
        # If a previous response was lost, acknowledge the persisted event
        # even if the alarm definition has subsequently been disabled.
        placeholders=",".join("?" for _ in ids)
        cur.execute(f"""SELECT alarm_id FROM {names['alarm_logs']}
          WHERE trip_id=? AND route_key=? AND alarm_id IN ({placeholders})""", (tid,key,*ids))
        existing={r[0] for r in cur.fetchall()}
        definitions={a["id"]:a for a in rows_for_route(cur,names,key)}
        for aid in ids:
            if aid in existing:
                recorded.append(aid); continue
            alarm=definitions.get(aid)
            if not alarm or accuracy>50:
                rejected.append(aid);continue
            distance=km_between(lat,lon,alarm["latitude"],alarm["longitude"])
            if distance>alarm["radiusKm"]+1e-8:
                rejected.append(aid);continue
            cur.execute(f"""MERGE INTO {names['alarm_logs']} AS target
              USING (SELECT ? AS trip_id, ? AS alarm_id, ? AS route_key,
                ? AS route_name, ? AS alarm_name, CAST(? AS DOUBLE) AS radius_km,
                CAST(? AS DOUBLE) AS distance_km, CAST(? AS TIMESTAMP) AS captured_at,
                CAST(? AS DOUBLE) AS latitude, CAST(? AS DOUBLE) AS longitude,
                CAST(? AS DOUBLE) AS accuracy_m, CAST(? AS DOUBLE) AS alarm_latitude,
                CAST(? AS DOUBLE) AS alarm_longitude) AS source
              ON target.trip_id=source.trip_id AND target.alarm_id=source.alarm_id
              WHEN NOT MATCHED THEN INSERT
              (trip_id,alarm_id,route_key,route_name,alarm_name,radius_km,distance_km,
              captured_at,latitude,longitude,accuracy_m,alarm_latitude,alarm_longitude,received_at)
              VALUES (source.trip_id,source.alarm_id,source.route_key,source.route_name,
              source.alarm_name,source.radius_km,source.distance_km,source.captured_at,
              source.latitude,source.longitude,source.accuracy_m,source.alarm_latitude,
              source.alarm_longitude,current_timestamp())""",
              (tid,aid,key,label,alarm["name"],alarm["radiusKm"],distance,at,lat,lon,
               accuracy,alarm["latitude"],alarm["longitude"]))
            recorded.append(aid)
    return {"locationSaved":sample,"minuteIndex":minute,"recordedAlarmIds":recorded,"rejectedAlarmIds":rejected}

def handle(method,path,body_reader,connect,journal):
    names=tables(journal)
    url=urlsplit(path)
    if method=="GET" and url.path=="/api/live-route":
        q=parse_qs(url.query)
        key,label=route_identity(q.get("route",[""])[0])
        with connect() as conn, conn.cursor() as cur:
            return view_route(cur,names,key,label)
    if method!="POST" or url.path not in ("/api/route-alarms","/api/route-alarms/disable","/api/live-route/events"):
        raise RouteError("Unknown live-route request.")
    body=body_reader()
    # Reject malformed events before obtaining a warehouse connection.
    if url.path=="/api/live-route/events":
        parse_event(body)
    with WRITE_LOCK, connect() as conn, conn.cursor() as cur:
        if url.path=="/api/route-alarms":
            return add_alarm(cur,names,body)
        if url.path=="/api/route-alarms/disable":
            return disable_alarm(cur,names,body)
        return save_event(cur,names,body)
