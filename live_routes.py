"""Authenticated Databricks route alarms and foreground GPS-event storage."""
from datetime import datetime, timezone
from hashlib import sha256
from math import acos, asin, cos, radians, sin, sqrt, isfinite
from threading import Lock
from urllib.parse import parse_qs, urlsplit
import json
import re

MAX_ALARMS = 500
ALARM_LOG_BATCH = 40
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
    return {k: prefix + ".`" + k + "`" for k in ("live_trip_locations", "route_alarms", "alarm_logs", "gps_capture_logs")}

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

def alarm_definition(key, label, item):
    if not isinstance(item, dict):
        raise RouteError("Invalid alarm definition.")
    name = item.get("name")
    if not isinstance(name, str) or not name.strip() or len(name.strip()) > 200:
        raise RouteError("Enter a location name of up to 200 characters.")
    name = name.strip()
    lat = number(item.get("latitude"), -90, 90, "alarm latitude")
    lon = number(item.get("longitude"), -180, 180, "alarm longitude")
    radius = number(item.get("radiusKm"), 0.1, 5, "alarm radius")
    if radius not in (0.1, 0.2, 0.5, 1, 5):
        raise RouteError("Alarm radius must be 100, 200, 500 or 1000 metres (legacy app: 5000 metres).")
    # Preserve the original deterministic ID, so legacy alarms and retries deduplicate.
    alarm_id = sha256(json.dumps([key,name,lat,lon,radius], separators=(",",":")).encode()).hexdigest()
    return (alarm_id,key,label,name,lat,lon,radius)

def add_alarm(cur, names, body):
    key, label = route_identity(body.get("route", ""))
    if key == "unassigned":
        raise RouteError("Enter a named route before adding alarms.")
    # Backward compatible with older APK clients submitting one alarm.
    items = body.get("alarms") if "alarms" in body else [body]
    if not isinstance(items,list) or not 1<=len(items)<=40:
        raise RouteError("Submit 1 to 40 alarm thresholds at a time.")
    definitions = {}
    for item in items:
        row = alarm_definition(key,label,item)
        definitions[row[0]] = row
    old = rows_for_route(cur,names,key)
    if len({a["id"] for a in old} | set(definitions)) > MAX_ALARMS:
        raise RouteError(f"Maximum {MAX_ALARMS} enabled alarms per route. Disable unused alarms first.")
    table = names["route_alarms"]
    # Validate the entire batch before writing it. One Delta MERGE stores all definitions.
    selects, args = [], []
    for row in definitions.values():
        selects.append("""SELECT CAST(? AS STRING) AS alarm_id, CAST(? AS STRING) AS route_key,
          CAST(? AS STRING) AS route_name, CAST(? AS STRING) AS alarm_name,
          CAST(? AS DOUBLE) AS latitude, CAST(? AS DOUBLE) AS longitude,
          CAST(? AS DOUBLE) AS radius_km""")
        args.extend(row)
    source = " UNION ALL ".join(selects)
    cur.execute(f"""MERGE INTO {table} AS target
      USING ({source}) AS source
      ON target.alarm_id=source.alarm_id
      WHEN MATCHED THEN UPDATE SET enabled=true
      WHEN NOT MATCHED THEN INSERT
      (alarm_id,route_key,route_name,alarm_name,latitude,longitude,radius_km,enabled,created_at)
      VALUES (source.alarm_id,source.route_key,source.route_name,source.alarm_name,
        source.latitude,source.longitude,source.radius_km,true,current_timestamp())""",tuple(args))
    data=view_route(cur,names,key,label)
    saved_ids={a["id"] for a in data["alarms"]}
    if not set(definitions).issubset(saved_ids):
        raise RouteError("Alarm confirmation incomplete. Refresh the route and retry the same batch if needed.")
    data["savedAlarmIds"]=sorted(definitions)
    return data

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
        pending = []
        for aid in ids:
            if aid in existing:
                continue
            alarm=definitions.get(aid)
            if not alarm or accuracy>50:
                rejected.append(aid);continue
            distance=km_between(lat,lon,alarm["latitude"],alarm["longitude"])
            if distance>alarm["radiusKm"]+1e-8:
                rejected.append(aid);continue
            pending.append((tid,aid,key,label,alarm["name"],alarm["radiusKm"],distance,
                            at,lat,lon,accuracy,alarm["latitude"],alarm["longitude"]))
        # A dense group of breaker alarms can all trigger on one GPS fix.
        # Batch the same idempotent MERGE rather than sending one SQL call per alarm.
        select = """SELECT CAST(? AS STRING) AS trip_id, CAST(? AS STRING) AS alarm_id,
            CAST(? AS STRING) AS route_key, CAST(? AS STRING) AS route_name,
            CAST(? AS STRING) AS alarm_name, CAST(? AS DOUBLE) AS radius_km,
            CAST(? AS DOUBLE) AS distance_km, CAST(? AS TIMESTAMP) AS captured_at,
            CAST(? AS DOUBLE) AS latitude, CAST(? AS DOUBLE) AS longitude,
            CAST(? AS DOUBLE) AS accuracy_m, CAST(? AS DOUBLE) AS alarm_latitude,
            CAST(? AS DOUBLE) AS alarm_longitude"""
        for offset in range(0,len(pending),ALARM_LOG_BATCH):
            batch=pending[offset:offset+ALARM_LOG_BATCH]
            source=" UNION ALL ".join([select]*len(batch))
            cur.execute(f"""MERGE INTO {names['alarm_logs']} AS target
              USING ({source}) AS source
              ON target.trip_id=source.trip_id AND target.alarm_id=source.alarm_id
              WHEN NOT MATCHED THEN INSERT
              (trip_id,alarm_id,route_key,route_name,alarm_name,radius_km,distance_km,
              captured_at,latitude,longitude,accuracy_m,alarm_latitude,alarm_longitude,received_at)
              VALUES (source.trip_id,source.alarm_id,source.route_key,source.route_name,
              source.alarm_name,source.radius_km,source.distance_km,source.captured_at,
              source.latitude,source.longitude,source.accuracy_m,source.alarm_latitude,
              source.alarm_longitude,current_timestamp())""",
              tuple(value for row in batch for value in row))
        if pending:
            # Only acknowledge events confirmed in Databricks. If a write or
            # confirmation fails, the existing retry mechanism safely retries it.
            cur.execute(f"""SELECT alarm_id FROM {names['alarm_logs']}
              WHERE trip_id=? AND route_key=? AND alarm_id IN ({placeholders})""", (tid,key,*ids))
            existing={r[0] for r in cur.fetchall()}
            if not {row[1] for row in pending}.issubset(existing):
                raise RouteError("Alarm log confirmation incomplete. Retry the event.")
        recorded=[aid for aid in ids if aid in existing and aid not in rejected]
    return {"locationSaved":sample,"minuteIndex":minute,"recordedAlarmIds":recorded,"rejectedAlarmIds":rejected}

GPS_DIAG_REASONS = {
    "paused": {"trip_paused"},
    "missed": {"no_capture_attempt", "gps_timeout", "permission_denied",
               "gps_unavailable", "low_accuracy", "no_fresh_fix",
               "capture_interrupted", "queue_full"}
}

def save_capture_status(cur, names, body):
    key, label = route_identity(body.get("route",""))
    tid = identifier(body.get("tripId"), "trip ID")
    started = body.get("startedAt")
    observed = body.get("observedAt")
    start = timestamp(started,"trip start")
    at = timestamp(observed,"diagnostic time")
    if at < start:
        raise RouteError("Diagnostic time precedes trip start.")
    entries = body.get("minutes")
    if not isinstance(entries,list) or not 1 <= len(entries) <= 100:
        raise RouteError("Expected 1 to 100 missing-minute records.")
    max_index = min(MAX_MINUTES-1, int((at-start).total_seconds()//60)-1)
    args, selects, seen = [], [], set()
    for entry in entries:
        if not isinstance(entry,dict):
            raise RouteError("Invalid capture diagnostic.")
        minute, status, reason = (entry.get(k) for k in ("minuteIndex","status","reason"))
        if type(minute) is not int or not 0 <= minute <= max_index or minute in seen:
            raise RouteError("Invalid diagnostic minute.")
        if not isinstance(status,str) or not isinstance(reason,str) or reason not in GPS_DIAG_REASONS.get(status,set()):
            raise RouteError("Invalid capture diagnostic reason.")
        seen.add(minute)
        selects.append("""SELECT CAST(? AS STRING) AS trip_id,
          CAST(? AS STRING) AS route_key, CAST(? AS STRING) AS route_name,
          CAST(? AS TIMESTAMP) AS started_at, CAST(? AS BIGINT) AS minute_index,
          CAST(? AS STRING) AS capture_status, CAST(? AS STRING) AS reason,
          CAST(? AS TIMESTAMP) AS observed_at""")
        args.extend((tid,key,label,started,minute,status,reason,observed))
    source = " UNION ALL ".join(selects)
    cur.execute(f"""MERGE INTO {names['gps_capture_logs']} AS target
      USING ({source}) AS source
      ON target.trip_id=source.trip_id AND target.minute_index=source.minute_index
      WHEN NOT MATCHED THEN INSERT
      (trip_id,route_key,route_name,started_at,minute_index,capture_status,reason,observed_at,received_at)
      VALUES (source.trip_id,source.route_key,source.route_name,source.started_at,
        source.minute_index,source.capture_status,source.reason,source.observed_at,current_timestamp())""",
        tuple(args))
    return {"savedMinutes":sorted(seen)}


def handle(method,path,body_reader,connect,journal):
    names=tables(journal)
    url=urlsplit(path)
    if method=="GET" and url.path=="/api/live-route":
        q=parse_qs(url.query)
        key,label=route_identity(q.get("route",[""])[0])
        with connect() as conn, conn.cursor() as cur:
            return view_route(cur,names,key,label)
    if method!="POST" or url.path not in ("/api/route-alarms","/api/route-alarms/disable","/api/live-route/events","/api/live-route/capture-status"):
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
        if url.path=="/api/live-route/capture-status":
            return save_capture_status(cur,names,body)
        return save_event(cur,names,body)
