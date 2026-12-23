"""Single-user local HTTP service. Run: python server.py"""
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import argparse
import hmac
import json
import math
import os
import re
import psycopg
from psycopg.types.json import Jsonb
import uuid

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
MAX_BODY = 15 * 1024 * 1024
MAX_DATABRICKS = 1024 * 1024
DEFAULT_DB = ROOT / "data" / "driving.sqlite3"

class Invalid(ValueError):
    pass

def validate_trips(value):
    if not isinstance(value,list) or len(value)>10000:
        raise Invalid("Expected up to 10,000 trip records.")
    ids=set()
    result=[]
    strings={"id":100,"date":10,"time":5,"origin":120,"destination":120,"vehicle":100,"roadType":10,"traffic":10,"fatigue":10,"notes":1000}
    specs={"odometerStart":(0,10000000,False),"odometerEnd":(0,10000000,False),"distance":(.1,100000,False),"duration":(1,10080,True),"breakMinutes":(0,10080,True),"continuousMinutes":(1,10080,True),"maxSpeed":(0,400,False),"fuel":(.01,10000,False),"fuelCost":(0,10000000,False),"otherCost":(0,10000000,False)}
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
        if t["roadType"] not in ("City","Highway","Mixed") or t["traffic"] not in ("","Light","Moderate","Heavy") or t["fatigue"] not in ("","Low","Moderate","High"): raise Invalid("Invalid road, traffic or fatigue value.")
        for key,(low,high,integer) in specs.items():
            v=item.get(key)
            if v is not None and (type(v) not in (float,int) or not low<=v<=high or (integer and v!=int(v))): raise Invalid("Invalid "+key+".")
            t[key]=v
        if t["distance"] is None or t["duration"] is None: raise Invalid("Distance and duration are required.")
        t["breakMinutes"]=t["breakMinutes"] or 0
        a,b=t["odometerStart"],t["odometerEnd"]
        if (a is None)!=(b is None) or (a is not None and (b<=a or abs(t["distance"]-(b-a))>.11)): raise Invalid("Invalid odometer readings.")
        c=t["continuousMinutes"]
        if c is not None and (c>t["duration"] or (t["breakMinutes"]==0 and c!=t["duration"])): raise Invalid("Invalid continuous driving duration.")
        if t["maxSpeed"] is not None and t["maxSpeed"]+.1<t["distance"]/(t["duration"]/60): raise Invalid("Maximum speed is below calculated average.")
        t["sample"]=item.get("sample") is True
        result.append(t)
    return result

def connect_db():
    database_url = os.environ.get("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is not configured.")

    conn = psycopg.connect(database_url)

    conn.execute("""
        CREATE TABLE IF NOT EXISTS journal (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision BIGINT NOT NULL,
            payload JSONB NOT NULL
        )
    """)

    conn.execute("""
        INSERT INTO journal (id, revision, payload)
        VALUES (1, 0, %s)
        ON CONFLICT (id) DO NOTHING
    """, (Jsonb([]),))

    return conn


def read_local():
    with connect_db() as conn:
        rev, payload = conn.execute(
            "SELECT revision, payload FROM journal WHERE id=1"
        ).fetchone()

    return {"revision": rev, "trips": payload}


def write_local(revision, trips):
    if type(revision) is not int or revision < 0:
        raise Invalid("Invalid revision.")

    with connect_db() as conn:
        cur = conn.execute(
            """
            UPDATE journal
            SET revision = revision + 1, payload = %s
            WHERE id = 1 AND revision = %s
            """,
            (Jsonb(trips), revision)
        )

        if cur.rowcount != 1:
            return None

    return {"revision": revision + 1}

def databricks_table():
    return "`main`.`my_driving`.`trip_backups`"

def connect_databricks():
    try:
        from databricks import sql
    except ImportError:
        raise Invalid("Install the optional Databricks dependencies first.") from None
    host=os.environ.get("DATABRICKS_SERVER_HOSTNAME","")
    path=os.environ.get("DATABRICKS_HTTP_PATH","")
    if not host or not path: raise Invalid("Configure the Databricks hostname and SQL warehouse HTTP path on the server.")
    if os.environ.get("DATABRICKS_CLIENT_ID") and os.environ.get("DATABRICKS_CLIENT_SECRET"):
        from databricks.sdk.core import Config, oauth_service_principal
        def provider():
            cfg=Config(host="https://"+host,client_id=os.environ["DATABRICKS_CLIENT_ID"],client_secret=os.environ["DATABRICKS_CLIENT_SECRET"])
            return oauth_service_principal(cfg)
        return sql.connect(server_hostname=host,http_path=path,credentials_provider=provider)
    return sql.connect(
    server_hostname=host,
    http_path=path,
    auth_type="databricks-oauth"
)

def backup_databricks(trips):
    payload=json.dumps({"version":1,"trips":trips},ensure_ascii=False,separators=(",",":"))
    if len(payload.encode("utf-8"))>MAX_DATABRICKS: raise Invalid("Databricks snapshot exceeds the 1 MB limit; download a JSON backup instead.")
    table=databricks_table()
    backup_id=str(uuid.uuid4())
    created=datetime.now(timezone.utc).isoformat()
    with connect_databricks() as conn:
        with conn.cursor() as cur:
            cur.execute(f"INSERT INTO {table} (backup_id, created_at, trip_count, payload_json) VALUES (?, ?, ?, ?)", (backup_id,created,len(trips),payload))
    return {"backup_id":backup_id,"created_at":created,"count":len(trips)}

def restore_databricks():
    table=databricks_table()
    with connect_databricks() as conn:
        with conn.cursor() as cur:
            cur.execute(f"SELECT backup_id, created_at, payload_json FROM {table} ORDER BY created_at DESC, backup_id DESC LIMIT 1")
            row=cur.fetchone()
    if row is None: return None
    data=json.loads(row[2])
    return {"backup_id":row[0],"created_at":row[1],"trips":validate_trips(data["trips"])}

class Handler(SimpleHTTPRequestHandler):
    def __init__(self,*a,**kw): super().__init__(*a,directory=str(PUBLIC),**kw)
    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https://my-driving-app.onrender.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
        )
        self.send_header("Cache-Control", "no-store")

        origin = self.headers.get("Origin")
        expected = os.environ.get(
            "DRIVING_ORIGIN",
            "http://" + self.headers.get("Host", "")
        )

        if origin in {expected, "https://localhost"}:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header(
                "Access-Control-Allow-Headers",
                "Authorization, Content-Type, Accept"
            )
            self.send_header(
                "Access-Control-Allow-Methods",
                "GET, POST, PUT, DELETE, OPTIONS"
            )

        super().end_headers()

    def json_response(self, status, data):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def authorize(self):
    origin = self.headers.get("Origin")
    expected = os.environ.get("DRIVING_ORIGIN", "http://" + self.headers.get("Host", ""))
    allowed_origins = {expected, "https://localhost"}

    if origin and origin not in allowed_origins:
        self.json_response(403, {"error": "Cross-origin request denied."})
        return False

    if origin:
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")

    token = os.environ.get("DRIVING_API_TOKEN", "")
    if token and not hmac.compare_digest(
        self.headers.get("Authorization", ""), "Bearer " + token
    ):
        self.json_response(401, {"error": "Invalid or missing application server token."})
        return False

    return True
    def read_body(self):
        if self.headers.get_content_type()!="application/json": raise Invalid("JSON body required.")
        size=int(self.headers.get("Content-Length","0"))
        if size<1 or size>MAX_BODY: raise Invalid("Invalid request size.")
        value=json.loads(self.rfile.read(size))
        if not isinstance(value,dict): raise Invalid("JSON object required.")
        return value
    def api(self,method):
        if not self.authorize():return
        route=self.path.split("?",1)[0]
        try:
            if route=="/api/trips" and method=="GET": self.json_response(200,read_local())
            elif route=="/api/trips" and method=="PUT":
                data=self.read_body()
                saved=write_local(data.get("revision"),validate_trips(data.get("trips")))
                if saved is None:self.json_response(409,{"error":"Server records changed. Reconnect to the server and retry your edit."})
                else:self.json_response(200,saved)
            elif route=="/api/databricks/backup" and method=="POST":
                data=self.read_body()
                self.json_response(201,backup_databricks(validate_trips(data.get("trips"))))
            elif route=="/api/databricks/latest" and method=="GET":
                data=restore_databricks()
                self.json_response(200,data) if data is not None else self.json_response(404,{"error":"No Databricks backup exists yet."})
            else:self.json_response(404,{"error":"API endpoint not found."})
        except (Invalid,json.JSONDecodeError,UnicodeDecodeError,ValueError) as exc:
            self.json_response(400,{"error":str(exc) if isinstance(exc,Invalid) else "Invalid request data."})
        except Exception as exc:
            # Never return vendor error strings because they may include credentials.
            print("API operation failed:",type(exc).__name__,flush=True)
            self.json_response(502,{"error":"Database operation failed. Check server configuration, warehouse access and permissions."})
    def do_OPTIONS(self):
    origin = self.headers.get("Origin")
    expected = os.environ.get("DRIVING_ORIGIN", "http://" + self.headers.get("Host", ""))
    allowed_origins = {expected, "https://localhost"}

    if origin not in allowed_origins:
        self.send_response(403)
        self.end_headers()
        return

    self.send_response(204)
    self.send_header("Access-Control-Allow-Origin", origin)
    self.send_header("Vary", "Origin")
    self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept")
    self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
    self.send_header("Access-Control-Max-Age", "600")
    self.end_headers()
    def do_GET(self):
        if self.path.startswith("/api/"):self.api("GET")
        else:super().do_GET()
    def do_POST(self):self.api("POST")
    def do_PUT(self):self.api("PUT")

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--port",type=int,default=int(os.environ.get("PORT","8000")))
    args=p.parse_args()
    server=ThreadingHTTPServer(("0.0.0.0",args.port),Handler)
    print(f"My Driving App running on port {args.port}",flush=True)
    print("Local development server; do not expose directly to the public internet.",flush=True)
    try:server.serve_forever()
    except KeyboardInterrupt:pass
    finally:server.server_close()
if __name__=="__main__":main()
