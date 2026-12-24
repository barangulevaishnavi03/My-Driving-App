/* Capture the start point only. No continuous tracking or destination GPS. */
(function(root){
  "use strict";
  const $=id=>document.getElementById(id);
  const form=$("trip-form"),dialog=$("trip-dialog"),pin=$("start-pincode");
  const fields=["startLatitude","startLongitude","startAccuracy","startCapturedAt"];
  const f=k=>form.elements.namedItem(k);
  const key="my-driving-start-draft-v2";
  let isNew=false,pending=false,sequence=0,pinEdits=0;
  const validPoint=p=>p&&typeof p==="object"&&[p.startLatitude,p.startLongitude,p.startAccuracy].every(Number.isFinite)&&
    p.startLatitude>=-90&&p.startLatitude<=90&&p.startLongitude>=-180&&p.startLongitude<=180&&p.startAccuracy>=0&&p.startAccuracy<=20000000&&
    typeof p.startCapturedAt==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(p.startCapturedAt)&&Number.isFinite(Date.parse(p.startCapturedAt))&&new Date(p.startCapturedAt).toISOString()===p.startCapturedAt;
  const validPin=x=>typeof x==="string"&&/^[1-9][0-9]{5}$/.test(x);
  function read(){
    if(fields.some(k=>f(k).value===""))return null;
    const p=Object.fromEntries(fields.map((k,i)=>[k,i===3?f(k).value:Number(f(k).value)]));
    return validPoint(p)?p:null;
  }
  function render(message=""){
    const p=read();
    $("gps-start-capture").disabled=pending;
    $("gps-start-clear").disabled=!pending&&!p&&!pin.value;
    $("gps-start-status").textContent=[message,p? p.startLatitude.toFixed(6)+", "+p.startLongitude.toFixed(6)+" · ±"+Math.round(p.startAccuracy)+" m · "+new Date(p.startCapturedAt).toLocaleString():""].filter(Boolean).join(" · ")||"Not captured";
  }
  function write(p){fields.forEach(k=>f(k).value=p?.[k]??"");render();}
  function clearDraft(){try{sessionStorage.removeItem(key);}catch(_){}}
  function saveDraft(){
    if(!isNew)return;
    const p=read(),startPincode=validPin(pin.value)?pin.value:"";
    try{
      if(p||startPincode)sessionStorage.setItem(key,JSON.stringify({point:p,startPincode}));
      else clearDraft();
    }catch(_){$("gps-draft-status").textContent="Draft could not be retained. Keep this form open until saving.";}
  }
  function setDeparture(p){
    if(!isNew||!p)return;
    const date=new Date(p.startCapturedAt);
    form.elements.date.value=root.DriveAnalytics.localDate(date);
    form.elements.time.value=String(date.getHours()).padStart(2,"0")+":"+String(date.getMinutes()).padStart(2,"0");
  }
  function open(trip){
    sequence++;pending=false;pinEdits=0;isNew=!trip;
    let draft={};
    if(isNew){try{draft=JSON.parse(sessionStorage.getItem(key)||"{}")||{};}catch(_){}}
    const p=isNew?draft.point:trip;
    pin.value=validPin(isNew?draft.startPincode:trip.startPincode)?(isNew?draft.startPincode:trip.startPincode):"";
    write(validPoint(p)?p:null);
    if(isNew)setDeparture(read());
    $("gps-pin-status").textContent="PIN code is editable. Verify the suggestion. Lookup: Geoapify / OpenStreetMap contributors.";
    $("gps-draft-status").textContent=isNew?"Unsaved start location is retained for this browser session only. No destination GPS is collected.":"Changes are saved only when you save this trip.";
  }
  function afterSave(){if(isNew)clearDraft();sequence++;pending=false;isNew=false;}
  function clear(){
    sequence++;pending=false;pinEdits++;pin.value="";write(null);saveDraft();
    $("gps-pin-status").textContent="Enter a PIN manually or capture your starting location.";
  }
  function capture(){
    if(!dialog.open||pending)return;
    if(!root.isSecureContext||!navigator.geolocation){render("Location unavailable. Use HTTPS and allow location permission.");return;}
    const req=++sequence;pending=true;render("Finding start location…");
    const current=()=>dialog.open&&req===sequence;
    navigator.geolocation.getCurrentPosition(async position=>{
      if(!current())return;
      let p;
      try{p={startLatitude:position.coords.latitude,startLongitude:position.coords.longitude,startAccuracy:position.coords.accuracy,startCapturedAt:new Date(position.timestamp).toISOString()};}catch(_){}
      if(!validPoint(p)){pending=false;render("Device returned invalid GPS data.");return;}
      pin.value="";const editVersion=++pinEdits;
      write(p);setDeparture(p);saveDraft();
      render(p.startAccuracy>100?"Low accuracy; recapture if needed":"Start captured");
      $("gps-pin-status").textContent="Looking up PIN code through Render…";
      try{
        const result=await root.DriveAPI.lookupPincode(p.startLatitude,p.startLongitude);
        if(!current())return;
        if(pinEdits===editVersion&&validPin(result.pincode)){pin.value=result.pincode;saveDraft();$("gps-pin-status").textContent="Suggested PIN code. Check and correct if needed. Geoapify / OpenStreetMap contributors.";}
        else if(pinEdits===editVersion)$("gps-pin-status").textContent="No Indian PIN found. Enter it manually.";
        else $("gps-pin-status").textContent="Your manual PIN entry has been kept.";
      }catch(error){
        if(current())$("gps-pin-status").textContent="Automatic PIN lookup unavailable. Enter it manually.";
      }finally{if(current()){pending=false;render();}}
    },error=>{
      if(!current())return;
      pending=false;
      render(({1:"Permission denied. Enable device location and allow this app.",2:"Location unavailable.",3:"Location timed out."})[error.code]||"Could not capture GPS.");
    },{enableHighAccuracy:true,timeout:20000,maximumAge:0});
  }
  $("gps-start-capture").addEventListener("click",capture);
  $("gps-start-clear").addEventListener("click",clear);
  pin.addEventListener("input",()=>{pinEdits++;saveDraft();render();});
  form.addEventListener("submit",event=>{
    if(pending){event.preventDefault();event.stopImmediatePropagation();$("gps-draft-status").textContent="Wait for GPS and PIN lookup, or clear the capture before saving.";}
  },true);
  dialog.addEventListener("close",()=>{if(!dialog.open){sequence++;pending=false;}});
  root.DriveGPS={open,afterSave,clearDraft};
})(window);
