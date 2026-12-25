"use strict";
const A=window.DriveAnalytics, $=id=>document.getElementById(id);
const fmt=(n,d=1)=>n==null?"—":n.toLocaleString("en-IN",{maximumFractionDigits:d});
const money=n=>n==null?"—":"₹"+fmt(n,2);
const hours=n=>Math.floor(n/60)+"h "+(Math.round(n%60))+"m";
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const id=()=>globalThis.crypto?.randomUUID?.()??("trip-"+Date.now()+"-"+Math.random().toString(36).slice(2));
let trips=[],token="",editing=null,view="dashboard",busy=false,revision=0,connected=false;
function notice(message,error=false){$("notice").hidden=false;$("notice").className=error?"error":"";$("notice").textContent=message;window.scrollTo({top:0,behavior:"smooth"});}
function parseRecords(raw){if(!Array.isArray(raw)||raw.length>10000)throw Error("Expected an array of up to 10,000 trips.");const result=raw.map(A.normalize);if(new Set(result.map(t=>t.id)).size!==result.length)throw Error("Duplicate trip IDs in backup.");return result;}
const API_BASE=(window.Capacitor?.isNativePlatform?.()||location.origin==="https://localhost")?"https://my-driving-app.onrender.com/api/":"/api/";
async function request(path,method="GET",body,access=token){
  const headers={Accept:"application/json"};
  if(access)headers.Authorization="Bearer "+access;
  if(body!==undefined)headers["Content-Type"]="application/json";
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),path==="pincode"?15000:90000);
  try{
    const res=await fetch(API_BASE+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),cache:"no-store",signal:controller.signal});
    let data;try{data=await res.json();}catch(_){throw Error("Render API did not return JSON. Check server deployment.");}
    if(!res.ok){const error=Error(data.error||"Server request failed.");error.status=res.status;throw error;}
    return data;
  }catch(e){if(e.name==="AbortError")throw Error("Server timed out. Refresh before retrying a save.");throw e;}
  finally{clearTimeout(timeout);}
}
function requireConnection(){if(!connected)throw Error("Connect or refresh from Databricks in Settings first.");}
async function persist(list){
  requireConnection();
  if(busy)throw Error("Another save is in progress.");
  if(list.length>10000)throw Error("Maximum of 10,000 trips.");
  busy=true;
  try{
    const saved=await request("trips","PUT",{trips:list,revision});
    if(saved.revision!==revision+1)throw Error("Unexpected revision. Refresh from Databricks before saving again.");
    revision=saved.revision;trips=list;
  }catch(error){
    // Do not retry a possibly committed write or overwrite an unseen revision.
    connected=false;
    throw error;
  }finally{busy=false;render();}
}
window.DriveAPI={lookupPincode:(latitude,longitude)=>{requireConnection();return request("pincode","POST",{latitude,longitude});}};
function sorted(list){return [...list].sort((a,b)=>(b.date+" "+b.time).localeCompare(a.date+" "+a.time));}
function empty(text){return '<div class="empty">'+esc(text)+'</div>';}
function metric(label,value,detail){return '<div class="metric"><div class="label">'+esc(label)+'</div><div class="value">'+esc(value)+'</div><div class="detail">'+esc(detail)+'</div></div>';}
function breakdown(rows,total,field="distance"){if(!rows.length)return empty("No trips recorded yet.");const colors=["#16a393","#3d83b0","#e2a953","#6f88a1"];return '<div class="breakdown">'+rows.map((r,i)=>{const pct=total?100*r[field]/total:0;return '<div class="breakdown-line"><strong>'+esc(r.name)+'</strong><span>'+fmt(pct,0)+'% · '+fmt(r[field],1)+(field==="distance"?" km":" trips")+'</span><div class="track"><span style="width:'+pct+'%;background:'+colors[i%colors.length]+'"></span></div></div>';}).join("")+'</div>';}
function renderInsights(data){return data.length?data.map(x=>'<div class="insight"><span class="insight-icon">↗</span><div><strong>'+esc(x.title)+'</strong><p>'+esc(x.detail)+'</p></div></div>').join(""):empty("Record a trip to start analysing your patterns.");}
function table(data,actions=false){if(!data.length)return empty("No matching journeys. Add a trip to begin.");return '<div class="table-wrap"><table><thead><tr><th>Date / time</th><th>Route / vehicle</th><th>Road</th><th>Distance</th><th>Drive time</th><th>Reported cost</th>'+(actions?"<th>Actions</th>":"")+'</tr></thead><tbody>'+data.map(t=>'<tr><td>'+esc(t.date)+'<small>'+esc(t.time)+(t.sample?' <span class="sample-tag">· Sample</span>':'')+'</small></td><td><strong>'+esc(t.origin)+" → "+esc(t.destination)+'</strong><small>'+esc(t.vehicle)+(t.startPincode?" · Start PIN "+esc(t.startPincode):"")+'</small></td><td>'+esc(t.roadType)+'</td><td>'+fmt(t.distance)+' km</td><td>'+hours(t.duration)+'</td><td>'+money(t.fuelCost===null&&t.otherCost===null?null:(t.fuelCost??0)+(t.otherCost??0))+'</td>'+(actions?'<td><div class="button-row"><button class="secondary" data-edit="'+esc(t.id)+'">Edit</button><button class="secondary" data-delete="'+esc(t.id)+'">Delete</button></div></td>':'')+'</tr>').join("")+'</tbody></table></div>';}
function renderDashboard(){const data=A.filterPeriod(trips,$("period").value),m=A.summarize(data);$("metrics").innerHTML=metric("TOTAL DISTANCE",fmt(m.distance)+" km",m.count+" trip(s)"+(m.sampleCount?" · "+m.sampleCount+" sample":""))+metric("DRIVING TIME",hours(m.duration),hours(m.breakMinutes)+" recorded breaks")+metric("FUEL ECONOMY",m.fuelEfficiency===null?"—":fmt(m.fuelEfficiency)+" km/l",m.fuelCount+" trips with fuel data")+metric("REPORTED EXPENSES",m.costCount?money(m.cost):"—",m.costCount+" trips with expense data");
const ds=A.daily(data),max=Math.max(1,...ds.map(d=>d.distance));$("chart-total").textContent=ds.length?"Latest "+ds.length+" active day(s)":"No data";$("distance-chart").innerHTML=ds.length?'<div class="bar-chart" aria-label="Kilometres by date">'+ds.map(d=>'<div class="bar-col" title="'+esc(d.name)+': '+fmt(d.distance)+' km"><span class="bar-value">'+fmt(d.distance,0)+'</span><div class="bar" style="height:'+Math.max(2,d.distance/max*72)+'%"></div><div class="bar-label">'+esc(d.name.slice(5))+'</div></div>').join("")+'</div>':empty("Your daily distance chart will appear here.");
$("road-chart").innerHTML=breakdown(A.group(data,t=>t.roadType),m.distance);const rs=A.routeGroups(data).slice(0,5);$("routes").innerHTML=rs.length?rs.map(r=>'<div class="route"><div><strong>'+esc(r.name)+'</strong><p>'+r.count+' trip(s)</p></div><span>'+fmt(r.distance)+' km</span></div>').join(""):empty("Your frequent routes will appear here.");$("quick-insights").innerHTML=renderInsights(A.insights(data).slice(0,3));$("recent").innerHTML=table(sorted(data).slice(0,5));}
function renderTrips(){const q=$("search").value.toLowerCase().trim(),road=$("road-filter").value;const data=sorted(trips).filter(t=>(!road||road===t.roadType)&&(!q||[t.origin,t.destination,t.vehicle,t.notes,t.date,t.startPincode].some(x=>x.toLowerCase().includes(q))));$("trip-count").textContent=data.length+" of "+trips.length+" trip(s)";$("trip-list").innerHTML=table(data,true);}
function renderAnalysis(){const m=A.summarize(trips);$("insight-metrics").innerHTML=metric("RECORDED TRIPS",fmt(m.count,0),m.sampleCount+" sample trip(s)")+metric("AVERAGE SPEED",m.averageSpeed===null?"—":fmt(m.averageSpeed)+" km/h","Distance ÷ driving time")+metric("AVERAGE TRIP",m.count?fmt(m.distance/m.count)+" km":"—","Distance per trip")+metric("BREAK TIME",hours(m.breakMinutes),"All reported breaks");$("full-insights").innerHTML=renderInsights(A.insights(trips));$("time-chart").innerHTML=breakdown(A.group(trips,A.timeOfDay).sort((a,b)=>b.count-a.count),trips.length,"count");const vs=A.group(trips,t=>t.vehicle);$("vehicles").innerHTML=vs.length?vs.map(v=>'<div class="route"><div><strong>'+esc(v.name)+'</strong><p>'+v.count+' trip(s) · '+hours(v.duration)+'</p></div><span>'+fmt(v.distance)+' km</span></div>').join(""):empty("Vehicle analysis appears after adding trips.");}
function render(){
  $("storage-label").textContent=connected?"Databricks · connected":"Databricks · not connected";
  for(const k of ["add-trip","export-csv","backup","import-file","sample","remove-sample"])$(k).disabled=!connected||busy;
  renderDashboard();renderTrips();renderAnalysis();renderDashboardTripTiming();
  if(!connected)document.querySelectorAll("button[data-edit],button[data-delete]").forEach(b=>b.disabled=true);
}
const TITLES={dashboard:["YOUR DRIVING OVERVIEW","Dashboard"],trips:["YOUR JOURNEYS","Trip history"],insights:["YOUR DRIVING PATTERNS","Pattern analysis"],settings:["YOUR DATA","Settings & backup"]};
function navigate(v){if(!TITLES[v])return;view=v;document.querySelectorAll(".view").forEach(x=>x.hidden=x.id!==v);document.querySelectorAll(".nav").forEach(x=>{x.classList.toggle("active",x.dataset.view===v);if(x.dataset.view===v)x.setAttribute("aria-current","page");else x.removeAttribute("aria-current")});$("page-kicker").textContent=TITLES[v][0];$("page-title").textContent=TITLES[v][1];$("notice").hidden=true;}
const form=$("trip-form"),dialog=$("trip-dialog");
// Main-page trip controls. In-progress data is deliberately held in memory only.
let dashboardTrip=null, finishingDashboardTrip=false, legacyTripTiming=false;
const tripClockTime=d=>String(d.getHours()).padStart(2,"0")+":"+String(d.getMinutes()).padStart(2,"0");
const tripClockLabel=d=>A.localDate(d)+" "+tripClockTime(d);
function renderDashboardTripTiming(){
  const draft=dashboardTrip;
  $("start-trip-time").disabled=!connected||busy||!!draft;
  $("end-trip-time").disabled=!connected||busy||!draft;
  $("add-trip").disabled=!connected||busy||!!draft;
  $("end-trip-time").textContent=draft?.end?"Complete trip details":"End Trip";
  $("discard-trip-time").hidden=!draft;
  $("discard-trip-time").disabled=busy;
  $("dashboard-trip-status").textContent=!draft?"Ready to start.":draft.end
    ?"Ended at "+tripClockLabel(draft.end)+" · awaiting trip details"
    :"Trip in progress · started "+tripClockLabel(draft.start);
  $("dashboard-trip-gps").textContent=draft?.gpsMessage||
    "Start Trip captures the time and attempts one GPS/PIN lookup. Use only while parked.";
}
function captureDashboardStart(draft){
  // Geolocation is requested only by the explicit Start Trip click, never by End Trip.
  const active=()=>dashboardTrip===draft&&!draft.end;
  if(!window.isSecureContext||!navigator.geolocation){
    draft.gpsMessage="GPS unavailable. Start time recorded; enter the start PIN manually after arrival.";
    renderDashboardTripTiming();return;
  }
  draft.gpsMessage="Capturing start GPS… remain parked until location is captured.";
  renderDashboardTripTiming();
  try{
    navigator.geolocation.getCurrentPosition(async position=>{
      if(!active())return;
      const {latitude,longitude,accuracy}=position.coords;
      if(![latitude,longitude,accuracy].every(Number.isFinite)||Math.abs(latitude)>90||Math.abs(longitude)>180||accuracy<0||accuracy>20000000){
        draft.gpsMessage="Invalid GPS response. Start time recorded; enter PIN manually.";
        renderDashboardTripTiming();return;
      }
      let capturedAt;
      try{capturedAt=new Date(position.timestamp).toISOString();}catch(_){
        draft.gpsMessage="Invalid GPS timestamp. Enter the start PIN manually.";
        renderDashboardTripTiming();return;
      }
      draft.gps={startLatitude:latitude,startLongitude:longitude,startAccuracy:accuracy,startCapturedAt:capturedAt};
      draft.gpsMessage="Start GPS captured. Looking up PIN…";
      renderDashboardTripTiming();
      try{
        const result=await window.DriveAPI.lookupPincode(latitude,longitude);
        if(!active())return;
        if(typeof result?.pincode==="string"&&/^[1-9][0-9]{5}$/.test(result.pincode)){
          draft.pin=result.pincode;
          draft.gpsMessage="Start GPS captured · PIN "+draft.pin;
        }else draft.gpsMessage="Start GPS captured. No PIN found; enter it manually after arrival.";
      }catch(_){
        if(!active())return;
        draft.gpsMessage="Start GPS captured. PIN lookup unavailable; enter it manually.";
      }
      if(active())renderDashboardTripTiming();
    },()=>{
      if(!active())return;
      draft.gpsMessage="Start GPS not captured. Start time recorded; enter the PIN manually.";
      renderDashboardTripTiming();
    },{enableHighAccuracy:true,timeout:20000,maximumAge:0});
  }catch(_){
    draft.gpsMessage="Start GPS unavailable. Start time recorded; enter the PIN manually.";
    renderDashboardTripTiming();
  }
}
$("start-trip-time").addEventListener("click",()=>{
  if(!connected||busy||dashboardTrip)return;
  // Preserve timestamps independently of GPS success/failure; GPS never changes them.
  dashboardTrip={id:id(),start:new Date(),end:null,gps:null,pin:"",gpsMessage:""};
  window.DriveGPS.clearDraft();
  renderDashboardTripTiming();
  captureDashboardStart(dashboardTrip);
});
$("end-trip-time").addEventListener("click",()=>{
  if(!connected||busy||!dashboardTrip)return;
  if(!dashboardTrip.end){
    dashboardTrip.end=new Date();
    dashboardTrip.gpsMessage=dashboardTrip.gps?(dashboardTrip.pin?"Start GPS captured · PIN "+dashboardTrip.pin:"Start GPS captured · PIN can be entered manually."):"Start GPS not captured · enter PIN manually.";
  }
  renderDashboardTripTiming();
  openTrip(null,true);
});
$("discard-trip-time").addEventListener("click",()=>{
  if(busy||!dashboardTrip)return;
  if(!confirm("Discard this unsaved trip and its start/end times?"))return;
  dashboardTrip=null;
  finishingDashboardTrip=false;
  window.DriveGPS.clearDraft();
  renderDashboardTripTiming();
});
function refreshTripTiming(requireComplete=false) {
  const f=form.elements, status=$("trip-timing-status");
  const anyEnd=Boolean(f.endDate.value || f.endTime.value);
  let message="";
  f.duration.readOnly = !(legacyTripTiming && !anyEnd);
  try {
    if (legacyTripTiming && !anyEnd) {
      message="Older trip: saved driving time retained. Enter an end date/time to calculate it automatically.";
    } else {
      f.duration.value="";
      if (!f.date.value || !f.time.value) throw Error("Enter a valid start date and time.");
      if (!f.endDate.value || !f.endTime.value) throw Error("Enter a valid end date and time.");
      if (f.breakMinutes.validity.badInput) throw Error("Enter valid break minutes.");
      const breaks=Number(f.breakMinutes.value||0);
      const elapsed=A.tripElapsedMinutes(f.date.value,f.time.value,f.endDate.value,f.endTime.value);
      const duration=elapsed-breaks;
      if (!Number.isInteger(breaks)||breaks<0||breaks>10080||duration<1||duration>10080)
        throw Error("Breaks must leave 1 to 10,080 minutes of driving time.");
      f.duration.value=String(duration);
      message="Elapsed: "+elapsed+" min | Breaks: "+breaks+" min | Driving: "+duration+" min";
    }
  } catch(error) {
    message=error.message;
    if (requireComplete) throw error;
  }
  const distance=Number(f.distance.value), duration=Number(f.duration.value);
  $("trip-average-speed").value=distance>0&&duration>0?(distance*60/duration).toFixed(1):"";
  status.textContent=message;
}
function openTripTiming(trip, fromDashboard=false) {
  legacyTripTiming=Boolean(trip&&!trip.endDate&&!trip.endTime);
  finishingDashboardTrip=!!fromDashboard;
  const f=form.elements;
  if(fromDashboard){
    f.date.value=A.localDate(dashboardTrip.start);
    f.time.value=tripClockTime(dashboardTrip.start);
    f.endDate.value=A.localDate(dashboardTrip.end);
    f.endTime.value=tripClockTime(dashboardTrip.end);
    // Restore the actual departure GPS snapshot, not the current arrival location.
    // Passing a snapshot uses DriveGPS's existing-record path and avoids stale manual drafts.
    window.DriveGPS.open({...dashboardTrip.gps,startPincode:dashboardTrip.pin||""});
  }else{
    window.DriveGPS.open(trip);
  }
  $("gps-start-capture").hidden=fromDashboard;
  const gpsHint=document.querySelector("#gps-capture .hint");
  if(gpsHint)gpsHint.textContent=fromDashboard
    ?"Only the location captured at Start Trip is used. You may correct the PIN or clear the location; no arrival GPS is collected."
    :"While parked, capture your current GPS position before departure. Your coordinates will be saved with this trip and sent through Render to Geoapify for an automatic PIN-code suggestion.";
  if(fromDashboard)$("gps-draft-status").textContent=dashboardTrip.gps
    ?"Location captured at departure. Check the PIN before saving."
    :"No start GPS was captured. Enter the starting PIN code manually if known.";
  refreshTripTiming();
}
form.addEventListener("input", e=>{
  if (["date","time","endDate","endTime","breakMinutes","distance","duration","odometerStart","odometerEnd"].includes(e.target.name))
    refreshTripTiming();
});
function unsavedStartedTrip() {
  return dialog.open && !editing && Boolean(form.elements.date.value && form.elements.time.value);
}
window.addEventListener("beforeunload",e=>{
  if(dashboardTrip||unsavedStartedTrip()) { e.preventDefault(); e.returnValue=""; }
});

function openTrip(trip, fromDashboard=false){if(!connected){navigate("settings");notice("Connect to Databricks before recording trips.",true);return;}editing=trip||null;form.reset();$("form-title").textContent=trip?"Edit trip":"Record a trip";$("form-error").hidden=true;const now=new Date();form.elements.date.value=A.localDate(now);form.elements.time.value=String(now.getHours()).padStart(2,"0")+":"+String(now.getMinutes()).padStart(2,"0");form.elements.vehicle.value=trips.length?sorted(trips)[0].vehicle:"";if(trip)for(const [k,v] of Object.entries(trip)){if(form.elements.namedItem(k))form.elements.namedItem(k).value=v??"";}syncOriginChoice();
syncDestinationChoice();
syncVehicleChoice();
openTripTiming(trip,fromDashboard);dialog.showModal();}
function canCloseTrip(){
  if(busy)return false;
  if(finishingDashboardTrip&&dashboardTrip)
    return confirm("Close trip details? Start and end times will remain on the dashboard, but unsaved entry fields will be discarded.");
  return !unsavedStartedTrip()||confirm("Discard unsaved trip details?");
}
function closeTrip(){if(canCloseTrip())dialog.close();}
function calcDistance(){const a=form.elements.odometerStart.value,b=form.elements.odometerEnd.value;if(a!==""&&b!==""&&Number(b)>Number(a)){form.elements.distance.value=(Number(b)-Number(a)).toFixed(1);}}
form.elements.odometerStart.addEventListener("input",calcDistance);form.elements.odometerEnd.addEventListener("input",calcDistance);
form.addEventListener("submit",async e=>{e.preventDefault();$("form-error").hidden=true;const btn=$("save-trip");btn.disabled=true;try{refreshTripTiming(true);const record=A.normalize({...Object.fromEntries(new FormData(form)),id:editing?.id??(finishingDashboardTrip?dashboardTrip.id:id()),sample:editing?.sample??false});const updated=trips.filter(t=>t.id!==record.id).concat(record);await persist(updated);window.DriveGPS.afterSave();if(finishingDashboardTrip){dashboardTrip=null;finishingDashboardTrip=false;renderDashboardTripTiming();}dialog.close();notice(editing?"Trip updated in Databricks.":"Trip saved to Databricks.");}catch(error){$("form-error").textContent=error.message;$("form-error").hidden=false;}finally{btn.disabled=false;}});
$("add-trip").onclick=()=>openTrip();$("close-dialog").onclick=closeTrip;$("cancel-trip").onclick=closeTrip;dialog.addEventListener("cancel",e=>{if(!canCloseTrip())e.preventDefault()});$("period").onchange=renderDashboard;$("search").oninput=renderTrips;$("road-filter").onchange=renderTrips;
document.addEventListener("click",async e=>{const b=e.target.closest("button");if(!b)return;if(b.dataset.view)navigate(b.dataset.view);if(b.dataset.goto)navigate(b.dataset.goto);if(b.dataset.edit){const t=trips.find(x=>x.id===b.dataset.edit);if(t)openTrip(t);}if(b.dataset.delete){const t=trips.find(x=>x.id===b.dataset.delete);if(t&&confirm("Delete this trip?")){try{await persist(trips.filter(x=>x.id!==t.id));notice("Trip deleted from Databricks.");}catch(error){notice(error.message,true);}}}});
function download(name,data,type){const url=URL.createObjectURL(new Blob([data],{type}));const a=document.createElement("a");a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function csvCell(x){let s=String(x??"");if(/^[\s]*[=+\-@]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"';}
$("export-csv").onclick=()=>{const keys=["date","time","endDate","endTime","origin","destination","vehicle","roadType","odometerStart","odometerEnd","distance","duration","breakMinutes","continuousMinutes","maxSpeed","traffic","fuel","fuelCost","otherCost","fatigue","notes","sample","startLatitude","startLongitude","startAccuracy","startCapturedAt","startPincode"];download("driving-trips.csv","\uFEFF"+[keys.join(","),...sorted(trips).map(t=>keys.map(k=>csvCell(t[k])).join(","))].join("\r\n"),"text/csv;charset=utf-8");};
$("backup").onclick=()=>download("driving-backup.json",JSON.stringify({version:1,trips},null,2),"application/json");
$("import-file").onchange=async e=>{const file=e.target.files[0];if(!file)return;try{if(file.size>15*1024*1024)throw Error("Backup file exceeds 15 MB.");const raw=JSON.parse(await file.text());if(raw.version!==1)throw Error("Unsupported backup version.");const incoming=parseRecords(raw.trips);if(!confirm("Merge "+incoming.length+" trip(s) into Databricks? Matching IDs will be updated."))return;const map=new Map(trips.map(t=>[t.id,t]));incoming.forEach(t=>map.set(t.id,t));await persist([...map.values()]);notice("Backup imported.");}catch(error){notice(error.message,true);}finally{e.target.value="";}};
$("sample").onclick=async()=>{if(trips.some(t=>t.sample)){notice("Sample trips are already present.");return;}const rows=[["Pune","Mumbai",155,180,"Highway",10,1050],["Pune","Kothrud",12,36,"City",1.1,115],["Pune","Satara",112,135,"Highway",7.6,790],["Satara","Pune",113,140,"Mixed",7.5,780],["Pune","Hinjewadi",25,65,"City",2,210],["Pune","Mumbai",156,190,"Highway",10.2,1070],["Mumbai","Pune",159,195,"Highway",10.1,1060]];try{const demo=rows.map((r,i)=>{const d=new Date();d.setDate(d.getDate()-(rows.length-1-i));return A.normalize({id:id(),date:A.localDate(d),time:i%2?"17:00":"08:30",origin:r[0],destination:r[1],distance:r[2],duration:r[3],roadType:r[4],fuel:r[5],fuelCost:r[6],vehicle:"Sample car",breakMinutes:i%2?15:0,continuousMinutes:i%2?Math.min(90,r[3]):r[3],fatigue:i%3?"Low":"Moderate",sample:true});});await persist([...trips,...demo]);notice("Seven sample trips added. They are included in the analysis until removed.");}catch(error){notice(error.message,true);}};
$("remove-sample").onclick=async()=>{try{await persist(trips.filter(t=>!t.sample));notice("Sample trips removed.");}catch(error){notice(error.message,true);}};
$("connect-server").onclick=async()=>{
  if(busy)return;
  const btn=$("connect-server"),access=$("server-token").value.trim()||token;
  if(!access){notice("Enter your Render application access token.",true);return;}
  busy=true;btn.disabled=true;connected=false;
  try{
    const data=await request("trips","GET",undefined,access);
    if(!Number.isSafeInteger(data.revision)||data.revision<0)throw Error("Invalid journal revision.");
    const list=parseRecords(data.trips);
    token=access;revision=data.revision;trips=list;connected=true;$("server-token").value="";
    navigate("dashboard");notice("Connected. Loaded "+trips.length+" trip(s) from Databricks.");
  }catch(error){trips=[];notice(error.message,true);}
  finally{busy=false;btn.disabled=false;render();}
};
$("disconnect-server").onclick=()=>{
  if(busy)return;
  connected=false;token="";revision=0;trips=[];$("server-token").value="";
  window.DriveGPS.clearDraft();render();notice("Disconnected from Databricks.");
};
const vehicleChoice = document.getElementById("vehicle-choice");
const customVehicle = document.getElementById("custom-vehicle");

vehicleChoice.addEventListener("change", function () {
    const isOther = this.value === "__other__";

    customVehicle.hidden = !isOther;
    customVehicle.required = isOther;
    customVehicle.value = isOther ? "" : this.value;

    if (isOther) customVehicle.focus();
});

function syncVehicleChoice() {
    const saved = customVehicle.value;

    const predefined = [...vehicleChoice.options].some(
        option => option.value === saved &&
                  saved !== "" &&
                  saved !== "__other__"
    );

    vehicleChoice.value = predefined
        ? saved
        : saved ? "__other__" : "";

    customVehicle.hidden = vehicleChoice.value !== "__other__";
    customVehicle.required = vehicleChoice.value === "__other__";
}
const originChoice = document.getElementById("origin-choice");
const customOrigin = document.getElementById("custom-origin");

originChoice.addEventListener("change", function () {
    const isOther = this.value === "__other__";

    customOrigin.hidden = !isOther;
    customOrigin.required = isOther;
    customOrigin.value = isOther ? "" : this.value;

    if (isOther) {
        customOrigin.focus();
    }
});

function syncOriginChoice() {
    const value = customOrigin.value;

    const predefined = [...originChoice.options]
        .some(option =>
            option.value === value &&
            value !== "__other__"
        );

    originChoice.value = predefined
        ? value
        : "__other__";

    customOrigin.hidden = predefined;
    customOrigin.required = !predefined;
}
const destinationBox = document.getElementById("destination-options");
const destinationInput = document.getElementById("custom-destination");

const destinationLocations = [
    "Pune",
    "Dharmabad",
    "Nanded",
    "Hyderabad",
    "Other"
];

destinationLocations.forEach(location => {

    const label = document.createElement("label");
    label.style.cssText = "display:flex;flex-direction:row;align-items:center;gap:10px;padding:6px;";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = location;
    checkbox.style.width = "18px";

    label.appendChild(checkbox);
    label.appendChild(document.createTextNode(location));
    destinationBox.appendChild(label);

    checkbox.addEventListener("change", function () {

        destinationBox.querySelectorAll("input").forEach(box => {
            if (box !== checkbox) box.checked = false;
        });

        const isOther = this.checked && location === "Other";

        destinationInput.hidden = !isOther;
        destinationInput.required = isOther;

        destinationInput.value = this.checked && !isOther
            ? location
            : "";

        validateDestination();

        if (isOther) destinationInput.focus();
    });
});

function validateDestination() {
    const boxes = destinationBox.querySelectorAll("input");
    const selected = [...boxes].some(box => box.checked);

    boxes[0].setCustomValidity(
        selected ? "" : "Please select a destination"
    );
}

function syncDestinationChoice() {
    const saved = destinationInput.value;
    const boxes = destinationBox.querySelectorAll("input");

    const isPredefined = destinationLocations
        .filter(location => location !== "Other")
        .includes(saved);

    boxes.forEach(box => {
        box.checked = isPredefined
            ? box.value === saved
            : saved !== "" && box.value === "Other";
    });

    destinationInput.hidden = !saved || isPredefined;
    destinationInput.required = !!saved && !isPredefined;

    validateDestination();
}

validateDestination();

render();navigate("settings");notice("Connect to Databricks using your Render application access token.");
