"""Databricks graph events: five-second speed samples and manual breaker marks."""
from math import ceil
from urllib.parse import urlsplit, parse_qs
from live_routes import RouteError, identifier, number, route_identity, tables, WRITE_LOCK

WINDOW_MS = 14 * 86400000
SAMPLE_MS = 5000
MAX_BATCH = 100
MAX_GRAPH_POINTS = 12000

def epoch(value, label):
    if type(value) is not int or not 946684800000 <= value <= 4102444800000:
        raise RouteError("Invalid " + label + ".")
    return value

def graph_table(journal):
    # Reuse validation of the configured catalog/schema.
    tables(journal)
    return journal.rsplit(".", 1)[0] + ".`trip_graph_events`"

def parse_batch(body):
    trip = identifier(body.get("tripId"), "trip ID")
    route_key, route_name = route_identity(body.get("route", ""))
    if route_key == "unassigned": raise RouteError("A named route is required.")
    start = epoch(body.get("startedAtMs"), "trip start")
    events = body.get("events")
    if not isinstance(events, list) or not 1 <= len(events) <= MAX_BATCH:
        raise RouteError("Submit 1 to 100 graph events.")
    rows = {}
    for e in events:
        if not isinstance(e, dict): raise RouteError("Invalid graph event.")
        eid = identifier(e.get("id"), "event ID")
        kind = e.get("type")
        if kind not in ("speed", "breaker"): raise RouteError("Invalid event type.")
        at = epoch(e.get("atMs"), "event time")
        if not start <= at < start + WINDOW_MS: raise RouteError("Event is outside the trip time window.")
        segment = epoch(e.get("segmentStartedAtMs"), "GPS segment start")
        if not start <= segment <= at: raise RouteError("Invalid GPS segment.")
        level = e.get("level")
        speed = e.get("speedKmh")
        if speed is not None: speed = number(speed, 0, 250, "speed")
        lat, lon, accuracy, fix = (e.get(k) for k in ("latitude","longitude","accuracyM","fixAtMs"))
        present = [v is not None for v in (lat,lon,accuracy,fix)]
        if any(present) and not all(present): raise RouteError("Incomplete GPS fix.")
        if all(present):
            lat = number(lat,-90,90,"latitude"); lon = number(lon,-180,180,"longitude")
            accuracy = number(accuracy,0,100,"GPS accuracy")
            fix = epoch(fix, "GPS fix time")
            if not start <= fix <= at or at-fix > 15000: raise RouteError("GPS fix is stale or outside trip.")
        if speed is not None and (fix is None or accuracy > 50 or at-fix>12000):
            raise RouteError("Speed requires an accurate fresh GPS fix.")
        if kind == "speed":
            if level is not None or speed is None or fix != at or eid != "s"+str((at-start)//SAMPLE_MS):
                raise RouteError("Invalid speed sample.")
        elif type(level) is not int or level not in (1,2,3) or not eid.startswith("b-"):
            raise RouteError("Invalid breaker level or ID.")
        row = (trip,eid,kind,route_key,route_name,start,at,segment,level,speed,lat,lon,accuracy,fix)
        if eid in rows and rows[eid] != row: raise RouteError("Conflicting graph events.")
        rows[eid]=row
    return list(rows.values())

def write_events(cur, table, rows):
    sql = """SELECT CAST(? AS STRING) AS trip_id, CAST(? AS STRING) AS event_id,
        CAST(? AS STRING) AS event_type, CAST(? AS STRING) AS route_key,
        CAST(? AS STRING) AS route_name, timestamp_millis(CAST(? AS BIGINT)) AS started_at,
        timestamp_millis(CAST(? AS BIGINT)) AS event_at,
        timestamp_millis(CAST(? AS BIGINT)) AS segment_started_at,
        CAST(? AS INT) AS breaker_level, CAST(? AS DOUBLE) AS speed_kmh,
        CAST(? AS DOUBLE) AS latitude, CAST(? AS DOUBLE) AS longitude,
        CAST(? AS DOUBLE) AS accuracy_m, timestamp_millis(CAST(? AS BIGINT)) AS fix_at"""
    fields = ("trip_id,event_id,event_type,route_key,route_name,started_at,event_at,"
              "segment_started_at,breaker_level,speed_kmh,latitude,longitude,accuracy_m,fix_at")
    source = " UNION ALL ".join([sql]*len(rows))
    values = ",".join("source."+f for f in fields.split(","))
    cur.execute(f"""MERGE INTO {table} AS target USING ({source}) AS source
        ON target.trip_id=source.trip_id AND target.event_id=source.event_id
        WHEN NOT MATCHED THEN INSERT ({fields},received_at)
        VALUES ({values},current_timestamp())""",tuple(v for row in rows for v in row))
    ids=[row[1] for row in rows]
    placeholders=",".join("?" for _ in ids)
    cur.execute(f"SELECT event_id FROM {table} WHERE trip_id=? AND event_id IN ({placeholders})",
                (rows[0][0],*ids))
    saved={r[0] for r in cur.fetchall()}
    if not set(ids).issubset(saved): raise RouteError("Graph event confirmation incomplete. Retry.")
    return {"savedIds":ids}

COLS = """event_id,event_type,unix_millis(started_at),unix_millis(event_at),
    unix_millis(segment_started_at),breaker_level,speed_kmh,latitude,longitude,
    accuracy_m,unix_millis(fix_at),location_name"""

def event_dict(row, cadence):
    return {"id":row[0],"type":row[1],"startedAtMs":int(row[2]),"atMs":int(row[3]),
            "segmentStartedAtMs":int(row[4]) if row[4] is not None else None,
            "level":int(row[5]) if row[5] is not None else None,
            "speedKmh":float(row[6]) if row[6] is not None else None,
            "latitude":float(row[7]) if row[7] is not None else None,
            "longitude":float(row[8]) if row[8] is not None else None,
            "accuracyM":float(row[9]) if row[9] is not None else None,
            "fixAtMs":int(row[10]) if row[10] is not None else None,
            "cadenceMs":cadence,"locationName":row[11]}

def read_graph(cur, table, minute_table, trip):
    cur.execute(f"SELECT COUNT(*), MIN(unix_millis(started_at)), MAX(unix_millis(event_at)) FROM {table} WHERE trip_id=? AND event_type='speed'", (trip,))
    n, first, last = cur.fetchone()
    cadence = SAMPLE_MS
    if n:
        if n > MAX_GRAPH_POINTS:
            # Bound chart payloads for very long trips, retaining every breaker.
            cadence=max(SAMPLE_MS,ceil(max(0,last-first)/MAX_GRAPH_POINTS/SAMPLE_MS)*SAMPLE_MS)
        cur.execute(f"""SELECT {COLS} FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY FLOOR((unix_millis(event_at)-unix_millis(started_at)) / ?)
            ORDER BY event_at,event_id) AS rn
          FROM {table} WHERE trip_id=? AND event_type='speed'
        ) AS sampled WHERE rn=1 ORDER BY event_at,event_id LIMIT {MAX_GRAPH_POINTS+1}""",(cadence,trip))
        speed=[event_dict(r,cadence) for r in cur.fetchall()]
    else:
        # Older trips have the existing minute-by-minute samples. Do not
        # manufacture five-second values for historical data.
        cur.execute(f"""SELECT minute_index,unix_millis(started_at),unix_millis(captured_at),
          speed_kmh,latitude,longitude,accuracy_m FROM {minute_table}
          WHERE trip_id=? AND speed_kmh IS NOT NULL ORDER BY captured_at LIMIT 20160""",(trip,))
        cadence=60000
        speed=[{"id":"minute-"+str(r[0]),"type":"speed","startedAtMs":int(r[1]),
                "atMs":int(r[2]),"segmentStartedAtMs":None,"level":None,
                "speedKmh":float(r[3]),"latitude":float(r[4]),"longitude":float(r[5]),
                "accuracyM":float(r[6]),"fixAtMs":int(r[2]),"cadenceMs":cadence} for r in cur.fetchall()]
    cur.execute(f"""SELECT {COLS} FROM {table} WHERE trip_id=? AND event_type='breaker'
      ORDER BY event_at,event_id LIMIT 5001""",(trip,))
    breakers=[event_dict(r,None) for r in cur.fetchall()]
    return {"tripId":trip,"events":speed+breakers[:5000],"cadenceMs":cadence,
            "breakerLimitReached":len(breakers)>5000}

def resolve_breaker_name(connect,table,body,lookup):
    """Enrich the already saved mark, using only its original coordinates."""
    trip=identifier(body.get("tripId"),"trip ID")
    eid=identifier(body.get("eventId"),"event ID")
    condition="trip_id=? AND event_id=? AND event_type='breaker'"
    params=(trip,eid)
    def result(name,status):
        return {"tripId":trip,"eventId":eid,"locationName":name,"status":status}
    with connect() as conn, conn.cursor() as cur:
        cur.execute(f"SELECT latitude,longitude,location_name FROM {table} WHERE {condition}",params)
        row=cur.fetchone()
    if row is None:raise RouteError("Save the breaker mark before resolving its location.")
    lat,lon,name=row
    if name:return result(name,"resolved")
    if lat is None or lon is None:return result(None,"no_gps")
    if lookup is None:raise RouteError("Location lookup is not configured.")
    # No database cursor or write lock is held during the provider request.
    place=lookup(float(lat),float(lon)).get("place")
    name=" ".join(place.split())[:200] if isinstance(place,str) else ""
    if not name:return result(None,"not_found")
    with WRITE_LOCK, connect() as conn, conn.cursor() as cur:
        cur.execute(f"UPDATE {table} SET location_name=? WHERE {condition} AND location_name IS NULL",(name,*params))
        cur.execute(f"SELECT location_name FROM {table} WHERE {condition}",params)
        saved=cur.fetchone()
    if not saved or not saved[0]:raise RouteError("Location name save confirmation incomplete. Retry.")
    return result(saved[0],"resolved")

def handle(method,path,body_reader,connect,journal,lookup=None):
    table=graph_table(journal)
    u=urlsplit(path)
    if method=="POST" and u.path=="/api/trip-graph/events":
        rows=parse_batch(body_reader())
        with WRITE_LOCK, connect() as conn, conn.cursor() as cur:
            return write_events(cur,table,rows)
    if method=="POST" and u.path=="/api/trip-graph/breaker-location":
        return resolve_breaker_name(connect,table,body_reader(),lookup)
    if method=="GET" and u.path=="/api/trip-graph":
        trip=identifier(parse_qs(u.query).get("tripId",[""])[0],"trip ID")
        with connect() as conn, conn.cursor() as cur:
            return read_graph(cur,table,tables(journal)["live_trip_locations"],trip)
    raise RouteError("Unknown graph request.")
