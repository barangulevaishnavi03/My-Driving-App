"""Per-device active-trip checkpoints. Databricks is authoritative for acknowledged saves."""
from datetime import datetime, timezone
import json
from urllib.parse import parse_qs, urlsplit
from live_routes import RouteError, identifier, route_identity, timestamp, number, tables, WRITE_LOCK
MAX_MS=14*86400000
MAX_MINUTES=20160

def integer(v,lo,hi,name):
    if type(v) is not int or not lo<=v<=hi:
        raise RouteError("Invalid "+name+".")
    return v

def ms(value,name):
    return int(timestamp(value,name).timestamp()*1000)

def point(v,start,at):
    if v is None:return None
    if not isinstance(v,dict):raise RouteError("Invalid GPS checkpoint.")
    return {"lat":number(v.get("lat"),-90,90,"latitude"),"lon":number(v.get("lon"),-180,180,"longitude"),
            "accuracy":number(v.get("accuracy"),0,20000000,"GPS accuracy"),"t":integer(v.get("t"),max(0,start-2000),at+5000,"GPS time"),
            "nativeKmh":None}

def pin(v):
    if not isinstance(v,str) or (v and (len(v)!=6 or not v.isascii() or not v.isdigit() or v[0]=="0")):
        raise RouteError("Invalid checkpoint PIN.")
    return v

def validate(body):
    if not isinstance(body,dict):raise RouteError("Invalid checkpoint.")
    device=identifier(body.get("deviceId"),"device ID")
    trip=identifier(body.get("tripId"),"trip ID")
    version=integer(body.get("version"),1,9007199254740991,"checkpoint version")
    key,route=route_identity(body.get("route"))
    if key=="unassigned":raise RouteError("Route is required.")
    start,at=ms(body.get("startedAt"),"trip start"),ms(body.get("checkpointAt"),"checkpoint time")
    # The checkpoint can be edited later than the journey duration (finished).
    phase=body.get("phase")
    if phase not in ("running","paused","finished","retired"):raise RouteError("Invalid checkpoint phase.")
    if at<start or (phase in ("running","paused") and at-start>MAX_MS):
        raise RouteError("Invalid trip time window.")
    if at>int(datetime.now(timezone.utc).timestamp()*1000)+300000:
        raise RouteError("Check the device clock before saving.")
    end=body.get("endedAt")
    end_ms=ms(end,"trip end") if end is not None else at
    if not start<=end_ms<=at or (end is not None and end_ms-start>MAX_MS):raise RouteError("Invalid trip end.")
    if phase=="finished" and end is None:raise RouteError("Missing trip end.")
    if phase in ("running","paused") and end is not None:raise RouteError("Unexpected trip end.")
    pause=body.get("pauseAt")
    pause_ms=ms(pause,"pause start") if pause is not None else None
    if (phase=="paused")!=(pause is not None) and phase!="retired":raise RouteError("Invalid pause state.")
    breaks=body.get("breaks")
    if not isinstance(breaks,list) or len(breaks)>1000:raise RouteError("Invalid breaks.")
    prev=start; clean=[]
    for item in breaks:
        if not isinstance(item,dict):raise RouteError("Invalid break.")
        a,b=ms(item.get("from"),"break start"),ms(item.get("to"),"break end")
        if not prev<=a<=b<=end_ms:raise RouteError("Invalid break order.")
        prev=b;clean.append({"from":item["from"],"to":item["to"]})
    if pause_ms is not None and not prev<=pause_ms<=end_ms:raise RouteError("Invalid pause start.")
    return {"deviceId":device,"tripId":trip,"version":version,"route":route,"startedAt":body["startedAt"],
            "checkpointAt":body["checkpointAt"],"phase":phase,"endedAt":end,"pauseAt":pause,
            "breaks":clean,"distanceKm":number(body.get("distanceKm"),0,100000,"distance"),
            "fixes":integer(body.get("fixes"),0,1000000,"GPS fixes"),"gaps":integer(body.get("gaps"),0,1000000,"GPS gaps"),
            "startPoint":point(body.get("startPoint"),start,at),"endPoint":point(body.get("endPoint"),start,at),
            "lastPoint":point(body.get("lastPoint"),start,at),"startPin":pin(body.get("startPin")),"endPin":pin(body.get("endPin"))}

def checkpoint_table(journal):
    # Reuse existing validated catalog/schema helper.
    return tables(journal)["gps_capture_logs"].rsplit(".",1)[0]+".`active_trip_sessions`"

def get_row(cur,table,device):
    cur.execute(f"SELECT checkpoint_json FROM {table} WHERE device_id=? LIMIT 2",(device,))
    rows=cur.fetchall()
    if len(rows)>1:raise RouteError("Multiple checkpoints exist for this device. Resolve the table before continuing.")
    if not rows:return None
    return json.loads(rows[0][0])

def recover(cur,journal,device):
    cp=get_row(cur,checkpoint_table(journal),device)
    result={"checkpoint":cp,"gpsMinutes":[],"alarmIds":[],"diagnostics":[]}
    if not cp or cp["phase"]=="retired":return result
    names=tables(journal);trip=cp["tripId"]
    cur.execute(f"""SELECT 'gps' AS kind, CAST(minute_index AS STRING) AS value, '' AS status
      FROM {names['live_trip_locations']} WHERE trip_id=?
      UNION ALL SELECT 'alarm', alarm_id, '' FROM {names['alarm_logs']} WHERE trip_id=?
      UNION ALL SELECT 'diag', CAST(minute_index AS STRING), capture_status
      FROM {names['gps_capture_logs']} WHERE trip_id=?""",(trip,trip,trip))
    for kind,value,status in cur.fetchall():
        if kind=="gps":result["gpsMinutes"].append(int(value))
        elif kind=="alarm":result["alarmIds"].append(value)
        else:result["diagnostics"].append({"minuteIndex":int(value),"status":status})
    return result

def save(cur,journal,body):
    cp=validate(body); table=checkpoint_table(journal)
    payload=json.dumps(cp,ensure_ascii=False,separators=(",",":"),allow_nan=False)
    # A terminal checkpoint cannot be revived by an older delayed request.
    # A new trip may claim the device only after the previous trip was retired.
    cur.execute(f"""MERGE INTO {table} AS t
    USING (SELECT ? AS device_id, ? AS trip_id, ? AS route_name,
      CAST(? AS TIMESTAMP) AS started_at, ? AS phase, CAST(? AS BIGINT) AS checkpoint_version,
      ? AS checkpoint_json) AS s ON t.device_id=s.device_id
    WHEN MATCHED AND ((t.trip_id=s.trip_id AND t.phase<>'retired'
      AND s.checkpoint_version>t.checkpoint_version AND t.started_at=s.started_at
      AND t.route_name=s.route_name)
      OR (t.trip_id<>s.trip_id AND t.phase='retired' AND s.started_at>t.started_at))
    THEN UPDATE SET trip_id=s.trip_id,route_name=s.route_name,started_at=s.started_at,phase=s.phase,
      checkpoint_version=s.checkpoint_version,checkpoint_json=s.checkpoint_json,updated_at=current_timestamp()
    WHEN NOT MATCHED THEN INSERT
      (device_id,trip_id,route_name,started_at,phase,checkpoint_version,checkpoint_json,updated_at)
      VALUES (s.device_id,s.trip_id,s.route_name,s.started_at,s.phase,s.checkpoint_version,s.checkpoint_json,current_timestamp())""",
      (cp["deviceId"],cp["tripId"],cp["route"],cp["startedAt"],cp["phase"],cp["version"],payload))
    actual=get_row(cur,table,cp["deviceId"])
    if actual!=cp:
        return {"accepted":False,"checkpoint":actual}
    return {"accepted":True,"tripId":cp["tripId"],"version":cp["version"]}

def handle(method,path,read_body,connect,journal):
    if method=="GET":
        device=identifier(parse_qs(urlsplit(path).query).get("deviceId",[""])[0],"device ID")
        with connect() as conn,conn.cursor() as cur:
            return recover(cur,journal,device)
    if method=="POST":
        body=read_body()
        with WRITE_LOCK,connect() as conn,conn.cursor() as cur:
            return save(cur,journal,body)
    raise RouteError("Unsupported active-trip request.")
