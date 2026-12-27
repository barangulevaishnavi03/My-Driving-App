"""My Driving App: Render + Databricks only. No local trip database."""
from datetime import datetime
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError
from threading import Lock
import argparse
import hmac
from hashlib import sha256
from http.cookies import SimpleCookie, CookieError
import secrets
import time
import json
import os
import re

ROOT=Path(__file__).resolve().parent
PUBLIC=ROOT/"public"
MAX_BODY=2*1024*1024
MAX_JOURNAL=1024*1024
RENDER_ORIGIN="https://my-driving-app.onrender.com"

class Invalid(ValueError): pass
class Unavailable(RuntimeError): pass

def validate_coords(lat,lon):
    if type(lat) not in (int,float) or type(lon) not in (int,float) or not -90<=lat<=90 or not -180<=lon<=180:
        raise Invalid("Invalid latitude or longitude.")

def tracking_iso(value):
    if not isinstance(value,str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z",value):
        raise Invalid("Invalid tracking timestamp.")
    try: return datetime.strptime(value,"%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError: raise Invalid("Invalid tracking timestamp.") from None

def tracking_ms(delta):
    return delta.days*86400000+delta.seconds*1000+delta.microseconds//1000

def validate_tracking(raw):
    if raw is None: return None
    if not isinstance(raw,dict): raise Invalid("Invalid tracking details.")
    start,end=tracking_iso(raw.get("startedAt")),tracking_iso(raw.get("endedAt"))
    elapsed=tracking_ms(end-start)
    if not 0<elapsed<=14*86400000: raise Invalid("Invalid tracked journey duration.")
    def offset(v):
        if type(v) is not int or not -840<=v<=840: raise Invalid("Invalid tracking time zone.")
        return v
    pauses=raw.get("breaks")
    if not isinstance(pauses,list) or len(pauses)>1000: raise Invalid("Invalid tracked breaks.")
    prev=start
    break_ms=0
    breaks=[]
    for b in pauses:
        if not isinstance(b,dict): raise Invalid("Invalid break.")
        a,z=tracking_iso(b.get("from")),tracking_iso(b.get("to"))
        if a<prev or z<a or z>end: raise Invalid("Invalid break sequence.")
        prev=z
        break_ms+=tracking_ms(z-a)
        breaks.append({"from":b["from"],"to":b["to"]})
    active=elapsed-break_ms
    if active<=0 or max(1,(active+30000)//60000)>10080 or (break_ms+30000)//60000>10080:
        raise Invalid("Invalid tracked driving or break duration.")
    distance=raw.get("estimatedDistanceKm")
    if type(distance) not in (float,int) or not 0<=distance<=100000: raise Invalid("Invalid GPS distance estimate.")
    def count(v):
        if type(v) is not int or not 0<=v<=1000000: raise Invalid("Invalid GPS counts.")
        return v
    return {"startedAt":raw["startedAt"],"endedAt":raw["endedAt"],
        "startOffsetMinutes":offset(raw.get("startOffsetMinutes")),"endOffsetMinutes":offset(raw.get("endOffsetMinutes")),
        "breaks":breaks,"elapsedSeconds":elapsed/1000,"activeSeconds":active/1000,"breakSeconds":break_ms/1000,
        "breakCount":len(breaks),"estimatedDistanceKm":distance,"gpsFixCount":count(raw.get("gpsFixCount")),"gpsGapCount":count(raw.get("gpsGapCount"))}

def tracked_fields(tracking):
    from datetime import timedelta
    try:
        start=tracking_iso(tracking["startedAt"])-timedelta(minutes=tracking["startOffsetMinutes"])
        end=tracking_iso(tracking["endedAt"])-timedelta(minutes=tracking["endOffsetMinutes"])
    except OverflowError: raise Invalid("Invalid tracking local time.") from None
    return {"date":start.date().isoformat(),"time":start.strftime("%H:%M"),"endDate":end.date().isoformat(),"endTime":end.strftime("%H:%M"),
        "duration":max(1,(round(tracking["activeSeconds"]*1000)+30000)//60000),
        "breakMinutes":(round(tracking["breakSeconds"]*1000)+30000)//60000}

def validate_trips(value):
    if not isinstance(value,list) or len(value)>10000:
        raise Invalid("Expected up to 10,000 trip records.")
    ids=set()
    result=[]
    strings={"id":100,"date":10,"time":5,"routeName":120,"origin":120,"destination":120,"vehicle":100,"roadType":10,"traffic":10,"fatigue":10,"notes":1000}
    specs={"odometerStart":(0,10000000,False),"odometerEnd":(0,10000000,False),"distance":(0,100000,False),"duration":(1,10080,True),"breakMinutes":(0,10080,True),"continuousMinutes":(1,10080,True),"maxSpeed":(0,400,False),"fuel":(.01,10000,False),"fuelCost":(0,10000000,False),"otherCost":(0,10000000,False)}
    for item in value:
        if not isinstance(item,dict): raise Invalid("Invalid trip record.")
        t={}
        for key,limit in strings.items():
            v=item.get(key,"")
            if not isinstance(v,str) or len(v)>limit: raise Invalid("Invalid "+key+".")
            t[key]=v.strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}",t["id"]) or t["id"] in ids: raise Invalid("Invalid or duplicate trip ID.")
        ids.add(t["id"])
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}",t["date"]) or not re.fullmatch(r"\d{2}:\d{2}",t["time"]): raise Invalid("Invalid trip date or time.")
        try: datetime.strptime(t["date"]+" "+t["time"],"%Y-%m-%d %H:%M")
        except ValueError: raise Invalid("Invalid trip date or time.") from None
        if not all(t[k] for k in ("origin","destination","vehicle")): raise Invalid("Origin, destination and vehicle are required.")
        if t["roadType"] not in ("City","Highway","Mixed","Unknown","Rail") or t["traffic"] not in ("","Light","Moderate","Heavy") or t["fatigue"] not in ("","Low","Moderate","High"): raise Invalid("Invalid road, traffic or fatigue value.")
        for key,(low,high,integer) in specs.items():
            v=item.get(key)
            if v is not None and (type(v) not in (float,int) or not low<=v<=high or (integer and v!=int(v))): raise Invalid("Invalid "+key+".")
            t[key]=v
        if t["duration"] is None: raise Invalid("Travel duration is required.")
        t["breakMinutes"]=t["breakMinutes"] or 0
        # Existing trips without an end time remain valid and unchanged.
        end_date=item.get("endDate","")
        end_time=item.get("endTime","")
        if not isinstance(end_date,str) or not isinstance(end_time,str):
            raise Invalid("Invalid end date or time.")
        t["endDate"],t["endTime"]=end_date.strip(),end_time.strip()
        t["tracking"]=validate_tracking(item.get("tracking"))
        if t["tracking"] is None and (t["distance"] is None or t["distance"]<.1):
            raise Invalid("Manual trips require a distance of at least 0.1 km.")
        use_tracked=item.get("useTrackedTime",False)
        if type(use_tracked) is not bool: raise Invalid("Invalid tracked time setting.")
        t["useTrackedTime"]=use_tracked
        if use_tracked:
            if t["tracking"] is None: raise Invalid("Missing recorded tracking details.")
            expected=tracked_fields(t["tracking"])
            if any(t[k]!=v for k,v in expected.items()):
                raise Invalid("Recorded timing differs from the entered trip fields.")
        elif t["endDate"] or t["endTime"]:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}",t["endDate"]) or not re.fullmatch(r"\d{2}:\d{2}",t["endTime"]):
                raise Invalid("Enter both valid end date and end time.")
            try:
                start=datetime.strptime(t["date"]+" "+t["time"],"%Y-%m-%d %H:%M")
                end=datetime.strptime(t["endDate"]+" "+t["endTime"],"%Y-%m-%d %H:%M")
            except ValueError: raise Invalid("Invalid trip start or end date/time.") from None
            elapsed=int((end-start).total_seconds()/60)
            expected=elapsed-t["breakMinutes"]
            if not 1<=expected<=10080 or t["duration"]!=expected:
                raise Invalid("Driving time must match start/end times minus breaks.")
        a,b=t["odometerStart"],t["odometerEnd"]
        if (a is None)!=(b is None) or (a is not None and (t["distance"] is None or b<=a or abs(t["distance"]-(b-a))>.11)): raise Invalid("Invalid odometer readings.")
        c=t["continuousMinutes"]
        if c is not None and (c>t["duration"] or (t["breakMinutes"]==0 and not (t["useTrackedTime"] and t["tracking"]["breakCount"]) and c!=t["duration"])): raise Invalid("Invalid continuous driving duration.")
        if t["maxSpeed"] is not None and t["distance"] is not None and t["maxSpeed"]+.1<t["distance"]/((t["tracking"]["activeSeconds"]/60 if t["useTrackedTime"] else t["duration"])/60): raise Invalid("Maximum speed is below calculated average.")
        pin=item.get("startPincode", "")
        if not isinstance(pin,str) or (pin and not re.fullmatch(r"[1-9][0-9]{5}", pin)):
            raise Invalid("Enter a valid 6-digit Indian PIN code.")
        t["startPincode"]=pin
        keys=("startLatitude","startLongitude","startAccuracy","startCapturedAt")
        values=[item.get(k) for k in keys]
        if all(v is None for v in values):
            t.update(dict.fromkeys(keys))
        else:
            lat,lon,accuracy,captured=values
            validate_coords(lat,lon)
            if type(accuracy) not in (int,float) or not 0<=accuracy<=20000000:
                raise Invalid("Invalid GPS accuracy.")
            if not isinstance(captured,str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z",captured):
                raise Invalid("Invalid GPS capture timestamp.")
            try: datetime.strptime(captured,"%Y-%m-%dT%H:%M:%S.%fZ")
            except ValueError: raise Invalid("Invalid GPS capture timestamp.") from None
            t.update(zip(keys,values))
        end_pin=item.get("endPincode","")
        if not isinstance(end_pin,str) or (end_pin and not re.fullmatch(r"[1-9][0-9]{5}",end_pin)):
            raise Invalid("Enter a valid 6-digit destination PIN code.")
        t["endPincode"]=end_pin
        end_keys=("endLatitude","endLongitude","endAccuracy","endCapturedAt")
        vals=[item.get(k) for k in end_keys]
        if all(v is None for v in vals):
            t.update(dict.fromkeys(end_keys))
        else:
            lat,lon,accuracy,captured=vals
            validate_coords(lat,lon)
            if type(accuracy) not in (int,float) or not 0<=accuracy<=20000000: raise Invalid("Invalid arrival GPS accuracy.")
            tracking_iso(captured)
            t.update(zip(end_keys,vals))
        t["sample"]=item.get("sample") is True
        result.append(t)
    return result


def journal_table():
    parts=os.environ.get("DATABRICKS_JOURNAL_TABLE","main.my_driving.trip_journal").split(".")
    if len(parts)!=3 or any(not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*",p) for p in parts):
        raise Unavailable("Configure the journal table as catalog.schema.table.")
    return ".".join("`"+p+"`" for p in parts)

def connect_databricks():
    from databricks import sql
    host=os.environ.get("DATABRICKS_SERVER_HOSTNAME","")
    path=os.environ.get("DATABRICKS_HTTP_PATH","")
    if not host or not path: raise Unavailable("Configure the Databricks hostname and SQL warehouse HTTP path.")
    client_id=os.getenv("DATABRICKS_CLIENT_ID")
    secret=os.getenv("DATABRICKS_CLIENT_SECRET")
    if client_id and secret:
        from databricks.sdk.core import Config, oauth_service_principal
        def provider():
            return oauth_service_principal(Config(
                host="https://"+host,
                client_id=client_id,
                client_secret=secret,
                scopes=["sql"]
            ))
        return sql.connect(server_hostname=host,http_path=path,credentials_provider=provider)
    if os.getenv("DATABRICKS_TOKEN"):
        return sql.connect(server_hostname=host,http_path=path,access_token=os.environ["DATABRICKS_TOKEN"])
    # Interactive OAuth retained for local development, not a reliable Render credential.
    if os.getenv("DATABRICKS_AUTH_TYPE")=="databricks-oauth" and not os.getenv("PORT"):
        return sql.connect(server_hostname=host,http_path=path,auth_type="databricks-oauth")
    raise Unavailable("Configure unattended Databricks OAuth credentials or an approved access token on Render.")

def read_row(cur):
    cur.execute(f"SELECT revision,payload_json FROM {journal_table()} WHERE journal_id=1 LIMIT 2")
    rows=cur.fetchall()
    if len(rows)!=1: raise Unavailable("Run databricks_setup.sql exactly once before connecting; the journal must contain one row.")
    rev,payload=rows[0]
    if type(rev) is not int or rev<0 or not isinstance(payload,str):
        raise Unavailable("Invalid journal row.")
    return rev,payload

def read_journal():
    with connect_databricks() as conn:
        with conn.cursor() as cur:
            rev,payload=read_row(cur)
    # Existing data is never silently discarded.
    return {"revision":rev,"trips":validate_trips(json.loads(payload))}

def write_journal(revision,trips):
    if type(revision) is not int or revision<0: raise Invalid("Invalid revision.")
    payload=json.dumps(trips,ensure_ascii=False,separators=(",",":"),allow_nan=False)
    if len(payload.encode("utf-8"))>MAX_JOURNAL: raise Invalid("This journal exceeds its 1 MiB safety limit. Export your records before expanding the storage model.")
    with connect_databricks() as conn:
        with conn.cursor() as cur:
            rev,_=read_row(cur)
            if rev!=revision: return None
            # Single atomic conditional update prevents lost updates from stale clients.
            cur.execute(f"UPDATE {journal_table()} SET revision=revision+1,payload_json=?,updated_at=current_timestamp() WHERE journal_id=1 AND revision=?",(payload,revision))
            # Confirm the exact payload and revision without relying on driver rowcount.
            rev,actual=read_row(cur)
            if rev!=revision+1 or actual!=payload: return None
    return {"revision":rev}

# One authenticated, server-side Geoapify connection for named-place search
# and reverse geocoding. Keep the API key off the client and limit concurrency.
pin_lock=Lock()
def provider_rows(path,params,timeout=6):
    key=os.environ.get("GEOAPIFY_API_KEY","").strip()
    if not key: raise Unavailable("Location lookup is not configured. Check GEOAPIFY_API_KEY in Render.")
    url="https://api.geoapify.com/"+path+"?"+urlencode({**params,"lang":"en","apiKey":key})
    if not pin_lock.acquire(timeout=2):raise Unavailable("Location lookup is busy. Please retry.")
    try:
        with urlopen(Request(url,headers={"Accept":"application/json","User-Agent":"MyDrivingApp/3.0"}),timeout=timeout) as response:
            result=json.loads(response.read(512*1024))
        if not isinstance(result,dict):raise Unavailable("Location provider returned an unexpected response.")
        rows=result.get("results")
        # Accept GeoJSON too if a proxy/provider returns that format.
        if rows is None and isinstance(result.get("features"),list):
            rows=[]
            for feature in result["features"]:
                if not isinstance(feature,dict) or not isinstance(feature.get("properties"),dict):continue
                row=dict(feature["properties"])
                geometry=feature.get("geometry") or {}
                if not isinstance(geometry,dict):continue
                coords=geometry.get("coordinates")
                if geometry.get("type")=="Point" and isinstance(coords,list) and len(coords)>=2:
                    row.setdefault("lon",coords[0]);row.setdefault("lat",coords[1])
                rows.append(row)
        if not isinstance(rows,list):raise Unavailable("Location provider returned an unexpected response.")
        return [row for row in rows if isinstance(row,dict)]
    except HTTPError as exc:
        if exc.code in (401,403):raise Unavailable("Location provider rejected the API key. Check its Geoapify project and restrictions in Render.") from None
        if exc.code==429:raise Unavailable("Location lookup quota reached. Retry later or check your Geoapify plan.") from None
        raise Unavailable("Location provider is unavailable. Retry later.") from None
    except (URLError,TimeoutError,OSError,json.JSONDecodeError,UnicodeDecodeError):
        raise Unavailable("Location lookup timed out or is unavailable. Retry later.") from None
    finally:pin_lock.release()

def geocode(path,params):
    return provider_rows("v1/geocode/"+path,{**params,"format":"json"})

def cleaned(value):
    return " ".join(value.split()) if isinstance(value,str) else ""

def place_label(row,limit=120):
    # Include the real result's name plus its formatted address when possible.
    name=cleaned(row.get("name"))
    address=cleaned(row.get("formatted"))
    if not address:
        parts=[]
        for fields in (("address_line1","street"),("suburb","district","neighbourhood"),("city","town","village","municipality","county"),("state",),("country",)):
            for field in fields:
                value=cleaned(row.get(field))
                if value:
                    if value.casefold() not in [part.casefold() for part in parts]:parts.append(value)
                    break
        address=", ".join(parts)
    value=name+", "+address if name and address and name.casefold() not in address.casefold() else address or name
    return value[:limit].strip(" ,") or None

def lookup_pincode(lat,lon):
    validate_coords(lat,lon)
    rows=geocode("reverse",{"lat":lat,"lon":lon,"limit":3})
    pin=None
    for row in rows:
        candidate=cleaned(row.get("postcode"))
        if cleaned(row.get("country_code")).lower()=="in" and re.fullmatch(r"[1-9][0-9]{5}",candidate):pin=candidate;break
    for row in rows:
        place=place_label(row)
        if place:return {"pincode":pin,"place":place}
    return {"pincode":pin,"place":None}

# Search using real map features; never turn a typed name into fabricated GPS.
# Generic categories are resolved around a named city or the device's fresh fix.
PLACE_CATEGORIES = [
    (r"(?:railway|railroad|train)\s+stations?", "public_transport.train", "Railway stations"),
    (r"metro\s+stations?", "public_transport.subway", "Metro stations"),
    (r"bus\s+(?:stations?|stops?|stands?)", "public_transport.bus", "Bus stations and stops"),
    (r"(?:petrol\s+pumps?|fuel\s+stations?|gas\s+stations?)", "service.vehicle.fuel", "Fuel stations"),
    (r"hospitals?", "healthcare.hospital", "Hospitals"),
    (r"hotels?", "accommodation.hotel", "Hotels"),
    (r"restaurants?", "catering.restaurant", "Restaurants"),
]
NEARBY_CATEGORIES = ("public_transport.train,public_transport.bus,public_transport.subway,"
                     "catering,commercial,healthcare.hospital,accommodation.hotel,service.vehicle.fuel,tourism.attraction")

def search_result_rows(rows, named_only=False):
    results=[];seen=set()
    for row in rows:
        lat,lon=row.get("lat"),row.get("lon")
        try:validate_coords(lat,lon)
        except Invalid:continue
        if named_only and not cleaned(row.get("name")):continue
        name=place_label(row,200)
        if not name:continue
        marker=(name.casefold(),round(lat,6),round(lon,6))
        if marker in seen:continue
        seen.add(marker)
        results.append({"name":name,"latitude":lat,"longitude":lon})
        if len(results)>=8:break
    return results

def lookup_category(category,lat,lon,radius=30000):
    return provider_rows("v2/places",{"categories":category,"conditions":"named",
        "filter":f"circle:{lon},{lat},{radius}","bias":f"proximity:{lon},{lat}","limit":12})

def search_places(query,location=None,mode="search"):
    if not isinstance(query,str):raise Invalid("Enter a location or stop name.")
    query=cleaned(query)
    if mode not in ("autocomplete","search","nearby"):raise Invalid("Invalid location search mode.")
    if (mode!="nearby" and not 2<=len(query)<=200) or len(query)>200:
        raise Invalid("Enter a location or stop name of 2 to 200 characters.")
    coords=None
    if location is not None:
        if not isinstance(location,dict):raise Invalid("Invalid current location.")
        lat,lon=location.get("latitude"),location.get("longitude")
        validate_coords(lat,lon);coords=(lat,lon)
    if mode=="nearby":
        if coords is None:return {"results":[],"message":"Allow location access or type a place name."}
        rows=lookup_category(NEARBY_CATEGORIES,*coords,radius=5000)
        return {"results":search_result_rows(rows,True),"message":"Nearby named places (within 5,000 m)."}
    bias="countrycode:in"
    if coords is not None:bias=f"proximity:{coords[1]},{coords[0]}|"+bias
    params={"text":query,"limit":8,"bias":bias}
    rows=geocode("autocomplete",params)
    # A station/hospital query should not suggest a city centre as the stop.
    category=None
    for pattern,code,label in PLACE_CATEGORIES:
        match=re.fullmatch(r"(.*?)\b("+pattern+r")(?:\s+near me)?",query,re.I)
        if match:
            category=(pattern,code,label,match.group(1).strip(" ,"));break
    if category:
        pattern,code,label,area=category
        # Only retain POIs from the textual suggestions; city/street matches
        # are not useful alarm targets for a generic station search.
        actual=[r for r in rows if cleaned(r.get("name")) and
                (r.get("result_type")=="amenity" or re.search(pattern,cleaned(r.get("name")),re.I))]
        direct=search_result_rows(actual,True)
        if len(direct)>=3:return {"results":direct,"message":""}
        center=coords;center_label="your current location"
        if area:
            # Resolve the typed area independently, rather than silently
            # substituting a local station when a distant city was requested.
            city_rows=geocode("search",{"text":area,"type":"city","limit":3,"bias":bias})
            center=None
            for r in city_rows:
                try:validate_coords(r.get("lat"),r.get("lon"))
                except Invalid:continue
                center=(r["lat"],r["lon"])
                center_label=cleaned(r.get("city")) or cleaned(r.get("name")) or area
                break
        if center is not None:
            try:
                related=search_result_rows(lookup_category(code,*center),True)
            except Unavailable:
                if not direct:raise
                related=[]
            # Direct named matches first, then clearly labelled related places.
            merged=[];seen=set()
            for r in direct+related:
                k=(r["name"].casefold(),round(r["latitude"],6),round(r["longitude"],6))
                if k not in seen:merged.append(r);seen.add(k)
            if merged:return {"results":merged[:8],"message":label+" near "+center_label+"; select the correct place."}
        if direct:return {"results":direct,"message":""}
        return {"results":[],"message":"No matching "+label.lower()+". Try the actual station or landmark name, or another city."}
    results=search_result_rows(rows)
    if not results and mode=="search":
        results=search_result_rows(geocode("search",params))
    # When name autocomplete misses a local business, search named POIs
    # around the device only on an explicit search (not on every keystroke).
    if not results and mode=="search" and coords is not None:
        lat,lon=coords
        results=search_result_rows(provider_rows("v2/places",{"categories":NEARBY_CATEGORIES,
            "conditions":"named","name":query,"filter":f"circle:{lon},{lat},30000",
            "bias":f"proximity:{lon},{lat}","limit":12}),True)
    return {"results":results,"message":""}

def allowed_origins():
    return {os.getenv("DRIVING_ORIGIN",RENDER_ORIGIN).rstrip("/"),RENDER_ORIGIN,"https://localhost"}

# Remember a browser using an opaque, signed, fixed-expiry session cookie.
# The application access token remains on the server; rotation invalidates
# outstanding sessions. Never store the original token in browser storage.
SESSION_COOKIE="__Host-driving_session"
SESSION_MAX_AGE=30*24*3600

def session_signature(token, payload):
    return hmac.new(token.encode("utf-8"),("my-driving-session-v1:"+payload).encode("ascii"),sha256).hexdigest()

def new_session(token, now=None):
    expires=int(time.time() if now is None else now)+SESSION_MAX_AGE
    payload=f"v1.{expires}.{secrets.token_hex(16)}"
    return payload+"."+session_signature(token,payload)

def valid_session(token, value, now=None):
    if not isinstance(value,str) or not re.fullmatch(r"v1\.\d{1,12}\.[0-9a-f]{32}\.[0-9a-f]{64}",value):
        return False
    version,expires,nonce,signature=value.split(".")
    at=int(time.time() if now is None else now)
    if not at<int(expires)<=at+SESSION_MAX_AGE:return False
    return hmac.compare_digest(signature,session_signature(token,".".join((version,expires,nonce))))

def session_cookie(value="", max_age=0):
    return f"{SESSION_COOKIE}={value}; Path=/; Max-Age={max_age}; Secure; HttpOnly; SameSite=Strict"

def web_origins():
    # Capacitor's cross-origin bearer flow remains separate.
    return {RENDER_ORIGIN,os.getenv("DRIVING_ORIGIN",RENDER_ORIGIN).rstrip("/")} - {"https://localhost"}

class Handler(SimpleHTTPRequestHandler):
    def __init__(self,*a,**kw): super().__init__(*a,directory=str(PUBLIC),**kw)
    def end_headers(self):
        self.send_header("X-Content-Type-Options","nosniff")
        self.send_header("Referrer-Policy","no-referrer")
        self.send_header("Content-Security-Policy","default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://my-driving-app.onrender.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'")
        self.send_header("Cache-Control","no-store")
        self.send_header("Permissions-Policy","geolocation=(self)")
        origin=self.headers.get("Origin")
        if origin in allowed_origins():
            self.send_header("Access-Control-Allow-Origin",origin)
            self.send_header("Vary","Origin")
            self.send_header("Access-Control-Allow-Headers","Authorization, Content-Type, Accept")
            self.send_header("Access-Control-Allow-Methods","GET, POST, PUT, OPTIONS")
        super().end_headers()
    def json_response(self,status,data,*,cookie=None):
        body=json.dumps(data,ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type","application/json; charset=utf-8")
        self.send_header("Content-Length",str(len(body)))
        if cookie is not None:self.send_header("Set-Cookie",cookie)
        self.end_headers()
        self.wfile.write(body)
    def same_web_request(self, require_origin=False):
        origin=self.headers.get("Origin")
        fetch_site=self.headers.get("Sec-Fetch-Site")
        if origin is not None and origin not in web_origins():return False
        if require_origin and origin not in web_origins():return False
        if fetch_site is not None and fetch_site not in ("same-origin","none"):return False
        return True
    def bearer_valid(self,token):
        return hmac.compare_digest(self.headers.get("Authorization","").encode(),("Bearer "+token).encode())
    def cookie_valid(self,token,method):
        # Only a first-party web client may use a cookie for authorization.
        # Require a matching Origin on all writes (CSRF protection).
        if not self.same_web_request(require_origin=method not in ("GET","HEAD")):return False
        try:
            parsed=SimpleCookie()
            raw=self.headers.get("Cookie","")
            if len(raw)>8192:return False
            parsed.load(raw)
            entry=parsed.get(SESSION_COOKIE)
            return entry is not None and valid_session(token,entry.value)
        except (CookieError,ValueError,TypeError):return False
    def authorize(self,method):
        origin=self.headers.get("Origin")
        if origin and origin not in allowed_origins():
            self.json_response(403,{"error":"Cross-origin request denied."});return False
        token=os.environ.get("DRIVING_API_TOKEN","")
        if len(token)<24:
            self.json_response(503,{"error":"Set a strong DRIVING_API_TOKEN in Render before using the trip database."});return False
        # If the caller explicitly provides a bearer, do not fall back to a cookie
        # when that bearer is invalid.
        ok=self.bearer_valid(token) if self.headers.get("Authorization") is not None else self.cookie_valid(token,method)
        if not ok:
            self.json_response(401,{"error":"Sign in using your application access token in Settings."});return False
        return True
    def session_action(self,route,method):
        if method!="POST":
            self.json_response(405,{"error":"Use POST for session operations."});return
        if not self.same_web_request(require_origin=True):
            self.json_response(403,{"error":"Remembered sign-in is only available on the web app."});return
        if route=="/api/logout":
            self.json_response(200,{"signedOut":True},cookie=session_cookie());return
        token=os.environ.get("DRIVING_API_TOKEN","")
        if len(token)<24:
            self.json_response(503,{"error":"Set a strong DRIVING_API_TOKEN in Render before using the trip database."});return
        if not self.bearer_valid(token):
            self.json_response(401,{"error":"Enter a valid application access token."});return
        self.json_response(200,{"remembered":True,"maxAge":SESSION_MAX_AGE},cookie=session_cookie(new_session(token),SESSION_MAX_AGE))
    def read_body(self):
        if self.headers.get_content_type()!="application/json": raise Invalid("JSON body required.")
        try: size=int(self.headers.get("Content-Length","0"))
        except ValueError: raise Invalid("Invalid request size.") from None
        if size<1 or size>MAX_BODY: raise Invalid("Invalid request size.")
        value=json.loads(self.rfile.read(size))
        if not isinstance(value,dict): raise Invalid("JSON object required.")
        return value
    def api(self,method):
        route=self.path.split("?",1)[0]
        if route in ("/api/session","/api/logout"):
            self.session_action(route,method);return
        if not self.authorize(method):return
        try:
            if route=="/api/trips" and method=="GET":
                self.json_response(200,read_journal())
            elif route=="/api/trips" and method=="PUT":
                data=self.read_body()
                saved=write_journal(data.get("revision"),validate_trips(data.get("trips")))
                if saved is None:self.json_response(409,{"error":"Server records changed. Refresh from Databricks and retry your edit."})
                else:self.json_response(200,saved)
            elif route=="/api/pincode" and method=="POST":
                data=self.read_body()
                self.json_response(200,lookup_pincode(data.get("latitude"),data.get("longitude")))
            elif route=="/api/places/search" and method=="POST":
                data=self.read_body()
                self.json_response(200,search_places(data.get("query"),data.get("location"),data.get("mode","search")))
            elif route=="/api/registration":
                import user_registration
                from live_routes import RouteError
                try:
                    result=user_registration.handle(method,self.path,self.read_body,connect_databricks,journal_table())
                except RouteError as exc:
                    raise Invalid(str(exc)) from None
                self.json_response(200,result)
            elif route=="/api/active-trip":
                import active_trips
                from live_routes import RouteError
                try:
                    result=active_trips.handle(method,self.path,self.read_body,connect_databricks,journal_table())
                except RouteError as exc:
                    raise Invalid(str(exc)) from None
                self.json_response(200,result)
            elif route in ("/api/trip-graph","/api/trip-graph/events","/api/trip-graph/breaker-location"):
                import trip_graph
                from live_routes import RouteError
                try:
                    result=trip_graph.handle(method,self.path,self.read_body,connect_databricks,journal_table(),lookup=lookup_pincode)
                except RouteError as exc:
                    raise Invalid(str(exc)) from None
                self.json_response(200,result)
            elif route in ("/api/live-route","/api/route-alarms","/api/route-alarms/disable","/api/live-route/events","/api/live-route/capture-status"):
                import live_routes
                try:
                    result=live_routes.handle(method,self.path,self.read_body,connect_databricks,journal_table())
                except live_routes.RouteError as exc:
                    raise Invalid(str(exc)) from None
                self.json_response(200,result)
            else:self.json_response(404,{"error":"API endpoint not found."})
        except Invalid as exc:self.json_response(400,{"error":str(exc)})
        except (json.JSONDecodeError,UnicodeDecodeError):self.json_response(400,{"error":"Invalid JSON data."})
        except Unavailable as exc:self.json_response(503,{"error":str(exc)})
        except Exception as exc:
            print("API operation failed:",type(exc).__name__,flush=True)
            self.json_response(502,{"error":"Databricks operation failed. Check configuration and warehouse availability; refresh before retrying a save."})
    def do_OPTIONS(self):
        if self.headers.get("Origin") not in allowed_origins():
            self.send_response(403);self.end_headers();return
        self.send_response(204);self.send_header("Access-Control-Max-Age","600");self.end_headers()
    def do_GET(self):
        if self.path.startswith("/api/"):self.api("GET")
        else:super().do_GET()
    def do_POST(self):self.api("POST")
    def do_PUT(self):self.api("PUT")

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--port",type=int,default=int(os.environ.get("PORT","8000")))
    args=p.parse_args()
    server=ThreadingHTTPServer(("0.0.0.0" if os.environ.get("PORT") else "127.0.0.1",args.port),Handler)
    print(f"My Driving App running on port {args.port}",flush=True)
    try:server.serve_forever()
    except KeyboardInterrupt:pass
    finally:server.server_close()
if __name__=="__main__":main()
