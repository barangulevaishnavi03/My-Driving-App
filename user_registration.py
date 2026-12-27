"""One-time personal-app registration, tied to the existing device identifier.
Profile information never substitutes for the application's authentication.
"""
import re
import unicodedata
from urllib.parse import urlsplit, parse_qs
from live_routes import RouteError, identifier, tables, WRITE_LOCK

def registration_table(journal):
    tables(journal)
    return journal.rsplit(".",1)[0]+".`user_registrations`"

def device_id(value):
    return identifier(value, "device ID")

def profile_text(value,label,limit):
    if not isinstance(value,str) or len(value)>limit*2 or any(unicodedata.category(c)=="Cc" for c in value):
        raise RouteError("Enter a valid "+label+".")
    text=" ".join(value.split())
    if not 1<=len(text)<=limit or not any(c.isalpha() for c in text):
        raise RouteError("Enter a valid "+label+" (up to "+str(limit)+" characters).")
    return text

def mobile_number(value):
    if not isinstance(value,str) or len(value)>40 or not re.fullmatch(r"[+0-9 ()-]+",value):
        raise RouteError("Enter a valid mobile number.")
    number=re.sub(r"[ ()-]","",value)
    # Accept Indian mobile numbers locally or internationally; also support
    # explicitly international numbers in E.164 format without verification.
    if re.fullmatch(r"[6-9][0-9]{9}",number):
        number="+91"+number
    elif re.fullmatch(r"91[6-9][0-9]{9}",number):
        number="+"+number
    if not re.fullmatch(r"\+[1-9][0-9]{6,14}",number) or (number.startswith("+91") and not re.fullmatch(r"\+91[6-9][0-9]{9}",number)):
        raise RouteError("Enter a 10-digit Indian mobile number or a valid number with its country code.")
    return number

def registration_status(cur,table,device):
    cur.execute(f"SELECT device_id FROM {table} WHERE device_id=? LIMIT 1",(device,))
    return {"registered":cur.fetchone() is not None}

def register(cur,table,body):
    device=device_id(body.get("deviceId"))
    name=profile_text(body.get("name"),"name",100)
    mobile=mobile_number(body.get("mobile"))
    city=profile_text(body.get("city"),"city",100)
    # Insert-only: repeat requests, timeouts and concurrent retries do not
    # overwrite the original registration. The response contains no PII.
    cur.execute(f"""MERGE INTO {table} AS target
      USING (SELECT CAST(? AS STRING) AS device_id, CAST(? AS STRING) AS full_name,
        CAST(? AS STRING) AS mobile_number, CAST(? AS STRING) AS city) AS source
      ON target.device_id=source.device_id
      WHEN NOT MATCHED THEN INSERT (device_id,full_name,mobile_number,city,registered_at)
      VALUES (source.device_id,source.full_name,source.mobile_number,source.city,current_timestamp())""",
      (device,name,mobile,city))
    result=registration_status(cur,table,device)
    if not result["registered"]:
        raise RouteError("Registration confirmation incomplete. Retry the same registration.")
    return result

def handle(method,path,body_reader,connect,journal):
    table=registration_table(journal)
    u=urlsplit(path)
    if method=="GET" and u.path=="/api/registration":
        device=device_id(parse_qs(u.query).get("deviceId",[""])[0])
        with connect() as conn, conn.cursor() as cur:
            return registration_status(cur,table,device)
    if method=="POST" and u.path=="/api/registration":
        body=body_reader()
        with WRITE_LOCK,connect() as conn,conn.cursor() as cur:
            return register(cur,table,body)
    raise RouteError("Unknown registration request.")
