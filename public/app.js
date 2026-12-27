"use strict";
const A=window.DriveAnalytics, $=id=>document.getElementById(id);
const fmt=(n,d=1)=>n==null?"—":n.toLocaleString("en-IN",{maximumFractionDigits:d});
const money=n=>n==null?"—":"₹"+fmt(n,2);
const hours=n=>Math.floor(n/60)+"h "+(Math.round(n%60))+"m";
const esc=v=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const id=()=>globalThis.crypto?.randomUUID?.()??("trip-"+Date.now()+"-"+Math.random().toString(36).slice(2));
let trips=[],token="",editing=null,view="dashboard",busy=false,revision=0,connected=false;
let authState="checking",remembered=false;
let registrationState="unknown";
function notice(message,error=false){$("notice").hidden=false;$("notice").className=error?"error":"";$("notice").textContent=message;window.scrollTo({top:0,behavior:"smooth"});}
function parseRecords(raw){if(!Array.isArray(raw)||raw.length>10000)throw Error("Expected an array of up to 10,000 trips.");const result=raw.map(A.normalize);if(new Set(result.map(t=>t.id)).size!==result.length)throw Error("Duplicate trip IDs in backup.");return result;}
const NATIVE_API=!!(window.Capacitor?.isNativePlatform?.()||location.origin==="https://localhost");
const API_BASE=NATIVE_API?"https://my-driving-app.onrender.com/api/":"/api/";
async function request(path,method="GET",body,access=token){
  const headers={Accept:"application/json"};
  if(access)headers.Authorization="Bearer "+access;
  if(body!==undefined)headers["Content-Type"]="application/json";
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),path==="places/search"?30000:path==="pincode"?15000:90000);
  try{
    const res=await fetch(API_BASE+path,{method,headers,body:body===undefined?undefined:JSON.stringify(body),cache:"no-store",credentials:NATIVE_API?"omit":"same-origin",signal:controller.signal});
    let data;try{data=await res.json();}catch(_){throw Error("Render API did not return JSON. Check server deployment.");}
    if(!res.ok){
      if(res.status===401&&connected&&authState==="signed"&&!["session","logout"].includes(path)){
        connected=false;token="";remembered=false;authState="required";
        notice("Sign-in expired. Reconnect in Settings while safely parked. Any active trip remains on this device.",true);
        render();
      }
      const error=Error(data.error||"Server request failed.");error.status=res.status;throw error;
    }
    return data;
  }catch(e){if(e.name==="AbortError")throw Error(["pincode","places/search"].includes(path)?"Location lookup timed out. Please retry.":"Server timed out. Refresh before retrying a save.");throw e;}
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
// Resolve only captured endpoints. Reuse the existing PIN lookup and serialize
// requests so arrival and departure cannot compete for the server's lookup lock.
const placeLookups=new Map();let placeTail=Promise.resolve();
function lookupEndpoint(latitude,longitude){
  requireConnection();
  const key=latitude+","+longitude;
  if(placeLookups.has(key))return placeLookups.get(key);
  if(placeLookups.size>=64)placeLookups.delete(placeLookups.keys().next().value);
  const result=placeTail.catch(()=>{}).then(()=>{requireConnection();return request("pincode","POST",{latitude,longitude});});
  placeTail=result.catch(()=>{});
  placeLookups.set(key,result);
  result.then(data=>{
    if(!data?.place&&placeLookups.get(key)===result)placeLookups.delete(key);
  },()=>{if(placeLookups.get(key)===result)placeLookups.delete(key);});
  return result;
}
window.DriveAPI={lookupPincode:lookupEndpoint};
function sorted(list){return [...list].sort((a,b)=>(b.date+" "+b.time).localeCompare(a.date+" "+a.time));}
function empty(text){return '<div class="empty">'+esc(text)+'</div>';}
function metric(label,value,detail){return '<div class="metric"><div class="label">'+esc(label)+'</div><div class="value">'+esc(value)+'</div><div class="detail">'+esc(detail)+'</div></div>';}
function breakdown(rows,total,field="distance"){if(!rows.length)return empty("No trips recorded yet.");const colors=["#16a393","#3d83b0","#e2a953","#6f88a1"];return '<div class="breakdown">'+rows.map((r,i)=>{const pct=total?100*r[field]/total:0;return '<div class="breakdown-line"><strong>'+esc(r.name)+'</strong><span>'+fmt(pct,0)+'% · '+fmt(r[field],1)+(field==="distance"?" km":" trips")+'</span><div class="track"><span style="width:'+pct+'%;background:'+colors[i%colors.length]+'"></span></div></div>';}).join("")+'</div>';}
function renderInsights(data){return data.length?data.map(x=>'<div class="insight"><span class="insight-icon">↗</span><div><strong>'+esc(x.title)+'</strong><p>'+esc(x.detail)+'</p></div></div>').join(""):empty("Record a trip to start analysing your patterns.");}
function table(data,actions=false){if(!data.length)return empty("No matching journeys. Add a trip to begin.");return '<div class="table-wrap"><table><thead><tr><th>Date / time</th><th>Route / vehicle</th><th>Road</th><th>Distance</th><th>Drive time</th><th>Reported cost</th>'+(actions?"<th>Actions</th>":"")+'</tr></thead><tbody>'+data.map(t=>'<tr><td>'+esc(t.date)+'<small>'+esc(t.time)+(t.sample?' <span class="sample-tag">· Sample</span>':'')+'</small></td><td><strong>'+esc(t.routeName||t.origin+" → "+t.destination)+'</strong>'+(t.routeName?'<small>'+esc(t.origin+" → "+t.destination)+'</small>':'')+'<small>'+esc(t.vehicle)+(t.startPincode?" · Start PIN "+esc(t.startPincode):"")+'</small></td><td>'+esc(t.roadType==="Unknown"?"Not recorded":t.roadType)+'</td><td>'+(t.distance===null?'—':fmt(t.distance,3)+' km')+'</td><td>'+hours(t.duration)+'</td><td>'+money(t.fuelCost===null&&t.otherCost===null?null:(t.fuelCost??0)+(t.otherCost??0))+'</td>'+(actions?'<td><div class="button-row"><button class="secondary" data-edit="'+esc(t.id)+'">Edit</button><button class="secondary" data-delete="'+esc(t.id)+'">Delete</button></div></td>':'')+'</tr>').join("")+'</tbody></table></div>';}
function renderDashboard(){const data=A.filterPeriod(trips,$("period").value),m=A.summarize(data);$("metrics").innerHTML=metric("TOTAL DISTANCE",(m.count&&!m.distanceCount?"—":fmt(m.distance)+" km"),m.count+" trip(s)"+(m.count>m.distanceCount?" · "+(m.count-m.distanceCount)+" without distance":"")+(m.sampleCount?" · "+m.sampleCount+" sample":""))+metric("DRIVING TIME",hours(m.duration),hours(m.breakMinutes)+" recorded breaks")+metric("FUEL ECONOMY",m.fuelEfficiency===null?"—":fmt(m.fuelEfficiency)+" km/l",m.fuelCount+" trips with fuel data")+metric("REPORTED EXPENSES",m.costCount?money(m.cost):"—",m.costCount+" trips with expense data");
const ds=A.daily(data),max=Math.max(1,...ds.map(d=>d.distance));$("chart-total").textContent=ds.length?"Latest "+ds.length+" active day(s)":"No data";$("distance-chart").innerHTML=ds.length?'<div class="bar-chart" aria-label="Kilometres by date">'+ds.map(d=>'<div class="bar-col" title="'+esc(d.name)+': '+fmt(d.distance)+' km"><span class="bar-value">'+(d.distanceCount?fmt(d.distance,0):"—")+'</span><div class="bar" style="height:'+(d.distanceCount?Math.max(2,d.distance/max*72):0)+'%"></div><div class="bar-label">'+esc(d.name.slice(5))+'</div></div>').join("")+'</div>':empty("Your daily distance chart will appear here.");
$("road-chart").innerHTML=breakdown(A.group(data,t=>t.roadType),m.distance);$("recent").innerHTML=table(sorted(data).slice(0,5));}
function renderTrips(){const q=$("search").value.toLowerCase().trim(),road=$("road-filter").value;const data=sorted(trips).filter(t=>(!road||road===t.roadType)&&(!q||[t.routeName,t.origin,t.destination,t.vehicle,t.notes,t.date,t.startPincode].some(x=>x.toLowerCase().includes(q))));$("trip-count").textContent=data.length+" of "+trips.length+" trip(s)";$("trip-list").innerHTML=table(data,true);}
function renderAnalysis(){const m=A.summarize(trips);$("insight-metrics").innerHTML=metric("RECORDED TRIPS",fmt(m.count,0),m.sampleCount+" sample trip(s)")+metric("AVERAGE SPEED",m.averageSpeed===null?"—":fmt(m.averageSpeed)+" km/h","Distance ÷ driving time")+metric("AVERAGE TRIP",m.distanceCount?fmt(m.distance/m.distanceCount)+" km":"—","Distance per measured trip")+metric("BREAK TIME",hours(m.breakMinutes),"All reported breaks");$("full-insights").innerHTML=renderInsights(A.insights(trips));$("time-chart").innerHTML=breakdown(A.group(trips,A.timeOfDay).sort((a,b)=>b.count-a.count),trips.length,"count");const vs=A.group(trips,t=>t.vehicle);$("vehicles").innerHTML=vs.length?vs.map(v=>'<div class="route"><div><strong>'+esc(v.name)+'</strong><p>'+v.count+' trip(s) · '+hours(v.duration)+'</p></div><span>'+(v.distanceCount?fmt(v.distance)+' km':'—')+'</span></div>').join(""):empty("Vehicle analysis appears after adding trips.");}
function renderAuth(){
  $("server-sign-in").hidden=authState==="checking"||authState==="signed";
  $("registration-status").hidden=registrationState!=="registered";
  $("registration-status").textContent=registrationState==="registered"?"This device is registered.":"";
  $("remember-device-option").hidden=NATIVE_API;
  $("server-token").disabled=busy;
  $("remember-device").disabled=busy;
  $("connect-server").disabled=busy;
  $("connect-server").textContent=authState==="signed"?"Refresh / reconnect":authState==="checking"?"Connecting…":"Connect / retry";
  $("disconnect-server").disabled=busy||(!connected&&authState==="required");
  $("auth-status").textContent=authState==="checking"?"Checking your saved sign-in…":
    authState==="signed"?(remembered?"Signed in on this browser for up to 30 days. ":"Signed in for this app session. ")+(connected?"Connected to Databricks.":"Use Refresh / reconnect; no token re-entry needed unless sign-in expired."):
    authState==="required"?"Enter your application access token once to sign in.":
    "Connection unavailable. Retry first; enter the token only if sign-in is required.";
}
function render(){
  renderAuth();
  $("storage-label").textContent=connected?"Databricks · connected":"Databricks · not connected";
  for(const k of ["export-csv","backup","import-file","sample","remove-sample"])$(k).disabled=!connected||busy;
  renderDashboard();renderTrips();renderAnalysis();renderDashboardTripTiming();
  if(!connected)document.querySelectorAll("button[data-edit],button[data-delete]").forEach(b=>b.disabled=true);
}
const TITLES={dashboard:["YOUR DRIVING OVERVIEW","Dashboard"],graphs:["TRIP SPEED & BREAKERS","Graphical Analysis"],trips:["YOUR JOURNEYS","Trip history"],insights:["YOUR DRIVING PATTERNS","Pattern analysis"],settings:["YOUR DATA","Settings & backup"]};
function navigate(v){if(!TITLES[v])return;view=v;document.querySelectorAll(".view").forEach(x=>x.hidden=x.id!==v);document.querySelectorAll(".nav").forEach(x=>{x.classList.toggle("active",x.dataset.view===v);if(x.dataset.view===v)x.setAttribute("aria-current","page");else x.removeAttribute("aria-current")});$("page-kicker").textContent=TITLES[v][0];$("page-title").textContent=TITLES[v][1];$("notice").hidden=true;TripGraph.setVisible(v==="graphs");}
const form=$("trip-form"),dialog=$("trip-dialog");
// Dashboard GPS tracker with device checkpoint and Databricks recovery.
let dashboardTrip=null,finishingDashboardTrip=false,legacyTripTiming=false,formTracking=null,formGeneration=0,endpointLookupVersion=0,endpointLookupPending=false;
const Tracker=window.DriveTripTracker;
const LiveRoutes=window.DriveLiveRoutes.create({request:(...args)=>request(...args)});
const TripGraph=new window.DriveTripGraph.TripGraph({request:(...args)=>request(...args)});
const Recovery=new window.DriveTripRecovery.Recovery({request:(...args)=>request(...args),connected:()=>connected});
function renderRecovery(){
  const pending=Recovery.pending;
  const box=$("trip-recovery-actions");
  box.hidden=!pending||!connected;
  textIfChanged("trip-recovery-message",Recovery.message+(Recovery.dirty?" · Latest checkpoint pending confirmation.":"")+(Recovery.warning?" · "+Recovery.warning:""));
  textIfChanged("trip-recovery-summary",pending?pending.route+" · Started "+tripClockLabel(new Date(pending.startedAt))+" · "+pending.phase:"");
  $("restore-active-trip").disabled=!connected||busy||!Recovery.ready||!pending;
  $("end-recovered-trip").disabled=!connected||busy||!Recovery.ready||!pending;
  $("end-recovered-trip").hidden=pending?.phase==="finished";
  textIfChanged("restore-active-trip",pending?.phase==="finished"?"Complete trip details":"Resume active trip");
  $("retry-trip-recovery").hidden=Recovery.ready||!connected||!!dashboardTrip;
  $("retry-trip-recovery").disabled=busy||Recovery.checking;
}
function trackerFor(tripId){
  return new Tracker.TripTracker({id:tripId,geo:window.isSecureContext?navigator.geolocation:null,
    lookupPin:async(lat,lon)=>(await window.DriveAPI.lookupPincode(lat,lon))?.pincode,
    onChange:()=>renderDashboardTripTiming()});
}
function checkpointQueueStats(){
  const cp=Recovery.pending;if(!cp)return;
  const data=Recovery.stats;
  data.pendingGps=[];data.pendingAlarms=[];data.pendingDiagnostics=[];
  for(const q of LiveRoutes.queue){
    if(q.body.tripId!==cp.tripId)continue;
    if(q.body.saveLocation&&Number.isInteger(q.minute))data.pendingGps.push(q.minute);
    data.pendingAlarms.push(...(q.body.alarmIds||[]));
    data.pendingDiagnostics.push(...(q.body.minutes||[]));
  }
}
async function recoverTrip(endNow){
  const cp=Recovery.pending;
  if(!cp||!connected||busy||!Recovery.ready||!Recovery.locked)return;
  busy=true;render();
  try{
    const needsSound=!endNow&&cp.phase!=="finished";
    if(needsSound&&!await LiveRoutes.ensureSound())throw Error("Required alarm audio could not initialize. Check device audio and retry while safely parked.");
    const config=await request("live-route?route="+encodeURIComponent(cp.route),"GET");
    const latest=await request("active-trip?deviceId="+encodeURIComponent(Recovery.device),"GET");
    if(latest?.checkpoint?.tripId===cp.tripId&&latest.checkpoint.phase!=="retired"){
      const prior=Recovery.stats;
      Recovery.stats={...latest,pendingGps:prior.pendingGps||[],pendingAlarms:prior.pendingAlarms||[],pendingDiagnostics:prior.pendingDiagnostics||[]};
    }else if(latest?.checkpoint?.phase==="retired"&&latest.checkpoint.tripId===cp.tripId){
      throw Error("This trip was already closed. Reconnect before continuing.");
    }
    if(needsSound&&!await LiveRoutes.ensureSound())throw Error("Required alarm audio could not initialize. Check device audio and retry while safely parked.");
    if(Recovery.pending?.tripId!==cp.tripId||!Recovery.locked)throw Error("Trip checkpoint changed. Reconnect first.");
    const d=trackerFor(cp.tripId);d.restore(cp);
    LiveRoutes.applyConfig(config);LiveRoutes.renderDefinitions();
    Recovery.attach();dashboardTrip=d;
    LiveRoutes.restoreSession(d,Recovery.stats);
    if(endNow&&d.phase!=="finished")await d.stop();
    else if(d.phase==="paused")d.resume();
    else if(d.phase==="running"){renderDashboardTripTiming();d.watch();}
    renderDashboardTripTiming();
  }catch(e){notice("Could not restore trip: "+e.message,true);}
  finally{busy=false;render();}
  if(dashboardTrip?.phase==="finished"&&connected)openTrip(null,true);
}
$("restore-active-trip").onclick=()=>void recoverTrip(false);
$("end-recovered-trip").onclick=()=>void recoverTrip(true);
$("retry-trip-recovery").onclick=async()=>{
  if(busy)return;await Recovery.check(trips.map(t=>t.id));checkpointQueueStats();render();
};

const tripClockTime=d=>String(d.getHours()).padStart(2,"0")+":"+String(d.getMinutes()).padStart(2,"0");
const tripClockLabel=d=>A.localDate(d)+" "+tripClockTime(d);
function textIfChanged(id,value){const n=$(id);if(n.textContent!==value)n.textContent=value;}
function renderDashboardTripTiming(){
  Recovery.tick();
  if(dashboardTrip&&!Recovery.locked){
    dashboardTrip.discard();dashboardTrip=null;Recovery.attached=false;
  }
  const d=dashboardTrip,phase=d?.phase,stats=d?.snapshot(),now=Date.now();
  $("start-trip-time").disabled=!connected||busy||!!d||!Recovery.canStart();
  $("pause-trip-time").disabled=busy||phase!=="running"||d?.breaks.length>=1000;
  $("resume-trip-time").disabled=busy||phase!=="paused";
  $("end-trip-time").disabled=busy||!d||phase==="stopping"||(phase==="finished"&&!connected);
  textIfChanged("end-trip-time",phase==="finished"?"Complete trip details":phase==="stopping"?"Capturing arrival…":"Stop Trip");
  $("discard-trip-time").hidden=!d;$("discard-trip-time").disabled=busy;
  const status=!d?"Ready to start.":phase==="paused"?"Paused · break in progress":phase==="stopping"?"Stopped · capturing arrival":phase==="finished"?"Trip ended · awaiting trip details":"Driving · started "+tripClockLabel(d.start);
  textIfChanged("dashboard-trip-status",status);
  textIfChanged("live-active-time",Tracker.formatDuration(stats?.activeMs||0));
  textIfChanged("live-break-time",Tracker.formatDuration(stats?.breakMs||0));
  textIfChanged("live-total-time",Tracker.formatDuration(stats?.elapsedMs||0));
  textIfChanged("live-break-count",(stats?.breakCount||0)+" break(s)");
  const distance=d&&d.fixes>=2?d.distanceKm:null;
  textIfChanged("live-distance",distance===null?"—":distance.toFixed(2)+" km");
  textIfChanged("live-average",distance!==null&&stats.activeMs>0?(distance*3600000/stats.activeMs).toFixed(1)+" km/h":"—");
  // Hide general help text. Show actionable GPS warnings or capture progress
  // only when an actual trip exists.
  let gpsMessage=d?.message||"";
  if(phase==="finished"&&!d.endPoint)gpsMessage="Arrival GPS unavailable.";
  if(gpsMessage.startsWith("GPS unavailable. Timing continues;"))gpsMessage="GPS unavailable. Trip timing continues.";
  const gpsVisible=!!d&&/acquiring|waiting|resuming|capturing|looking up|not captured|unavailable|denied|low gps|incomplete|background|gap|failed|error|interrupted/i.test(gpsMessage);
  $("dashboard-trip-gps").hidden=!gpsVisible;
  textIfChanged("dashboard-trip-gps",gpsVisible?gpsMessage:"");
  const issues=[];
  if(d?.gaps)issues.push(d.gaps+" tracking gap(s) or rejected jumps");
  if(d?.startPin)issues.push("Start PIN "+d.startPin);
  if(d?.endPin)issues.push("Destination PIN "+d.endPin);
  if(phase==="running"&&d?.live&&now-d.live.t>30000)issues.push("Location is stale: check device GPS when parked.");
  $("dashboard-trip-quality").hidden=!issues.length;
  textIfChanged("dashboard-trip-quality",issues.join(" · "));
  const live=d?.live,link=$("live-map-link");
  $("live-location-detail").hidden=!live;
  if(live){
    const label=phase==="running"?"Latest GPS fix":phase==="paused"?"Last known position (paused)":phase==="finished"||phase==="stopping"?"Last recorded position":"Location";
    textIfChanged("live-location-detail",label+" · ±"+Math.round(live.accuracy)+" m · "+new Date(live.t).toLocaleTimeString());
    link.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(live.lat+","+live.lon);
    link.hidden=false;
  }else{
    textIfChanged("live-location-detail","");link.hidden=true;link.removeAttribute("href");
  }
  Tracker.drawTrace($("live-route-canvas"),d);
  LiveRoutes.render(d,connected,busy);
  TripGraph.update(d,LiveRoutes.session?.route,connected,busy,trips,view==="graphs");
  if(d)Recovery.capture(d,LiveRoutes.session?.route);
  renderRecovery();
}
$("start-trip-time").addEventListener("click",async()=>{
  if(!connected||busy||dashboardTrip||!Recovery.canStart())return;
  if(!LiveRoutes.prepareStart())return;
  busy=true;render();
  try{
    if(!await LiveRoutes.ensureSound())throw Error("Required alarm audio could not initialize. Check device audio and retry while safely parked.");
    if(!connected||dashboardTrip||!Recovery.canStart())return;
    window.DriveGPS.clearDraft();
    dashboardTrip=trackerFor(id());
    Recovery.attach();
    LiveRoutes.start(dashboardTrip);
    dashboardTrip.begin();
  }catch(e){notice(e.message,true);}
  finally{busy=false;render();}
});
$("pause-trip-time").addEventListener("click",()=>{if(!busy)dashboardTrip?.pause();});
$("resume-trip-time").addEventListener("click",async()=>{
  const d=dashboardTrip;
  if(busy||!d||d.phase!=="paused")return;
  busy=true;render();
  try{
    if(!await LiveRoutes.ensureSound())throw Error("Required alarm audio could not initialize. Check device audio and retry while safely parked.");
    if(dashboardTrip===d&&d.phase==="paused"&&Recovery.locked)d.resume();
  }catch(e){notice(e.message,true);}
  finally{busy=false;render();}
});
$("end-trip-time").addEventListener("click",async()=>{
  if(busy||!dashboardTrip)return;
  const d=dashboardTrip;
  if(d.phase==="finished"){if(connected)openTrip(null,true);return;}
  if(!["running","paused"].includes(d.phase))return;
  await d.stop();
  if(dashboardTrip===d&&d.phase==="finished"){
    renderDashboardTripTiming();
    if(connected)openTrip(null,true);
    else notice("Trip stopped. Reconnect to Databricks, then select Complete trip details.");
  }
});
$("discard-trip-time").addEventListener("click",()=>{
  if(busy||!dashboardTrip||!confirm("Discard the unsaved trip, GPS estimate and recorded times?"))return;
  Recovery.capture(dashboardTrip,LiveRoutes.session?.route,true);Recovery.retire();
  dashboardTrip.discard();dashboardTrip=null;finishingDashboardTrip=false;
  window.DriveGPS.clearDraft();renderDashboardTripTiming();
});
document.addEventListener("visibilitychange",()=>{
  if(document.hidden&&dashboardTrip?.phase==="running"){
    dashboardTrip.markGap();
    dashboardTrip.message="App went into the background. GPS recording may be incomplete.";
    renderDashboardTripTiming();
    Recovery.capture(dashboardTrip,LiveRoutes.session?.route,true);
  }
});
window.addEventListener("pagehide",()=>{
  if(dashboardTrip)Recovery.capture(dashboardTrip,LiveRoutes.session?.route,true);
  Recovery.release();
});
window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});
setInterval(()=>{if(dashboardTrip)renderDashboardTripTiming();else{Recovery.tick();renderRecovery();if(connected)$("start-trip-time").disabled=busy||!Recovery.canStart();}},1000);
function usesTrackedTime(){return !!formTracking&&$("use-tracked-time").checked;}
function syncRecordedTime(reset=false){
  const on=usesTrackedTime(),f=form.elements;
  for(const key of ["date","time","endDate","endTime","breakMinutes"])f[key].readOnly=on;
  if(on&&reset){
    const entry=A.trackedFields(formTracking);
    for(const [key,value] of Object.entries(entry))f[key].value=String(value);
  }
}
function refreshTripTiming(requireComplete=false){
  const f=form.elements,status=$("trip-timing-status"),anyEnd=Boolean(f.endDate.value||f.endTime.value);
  let message="",preciseMinutes=null;
  f.duration.readOnly=!(legacyTripTiming&&!anyEnd);
  try{
    if(usesTrackedTime()){
      const values=A.trackedFields(formTracking);
      f.duration.value=String(values.duration);
      preciseMinutes=formTracking.activeSeconds/60;
      message="Recorded journey: "+Tracker.formatDuration(formTracking.elapsedSeconds*1000)+" | Breaks: "+Tracker.formatDuration(formTracking.breakSeconds*1000)+" ("+formTracking.breakCount+") | Driving: "+Tracker.formatDuration(formTracking.activeSeconds*1000);
    }else if(legacyTripTiming&&!anyEnd){
      message="Older trip: saved driving time retained. Enter an end date/time to calculate it automatically.";
    }else{
      f.duration.value="";
      if(!f.date.value||!f.time.value||!f.endDate.value||!f.endTime.value)throw Error("Enter valid start and end dates and times.");
      if(f.breakMinutes.validity.badInput)throw Error("Enter valid break minutes.");
      const breaks=Number(f.breakMinutes.value||0),elapsed=A.tripElapsedMinutes(f.date.value,f.time.value,f.endDate.value,f.endTime.value);
      const duration=elapsed-breaks;
      if(!Number.isInteger(breaks)||breaks<0||breaks>10080||duration<1||duration>10080)throw Error("Breaks must leave 1 to 10,080 minutes of driving time.");
      f.duration.value=String(duration);message="Elapsed: "+elapsed+" min | Breaks: "+breaks+" min | Driving: "+duration+" min";
    }
  }catch(error){message=error.message;if(requireComplete)throw error;}
  const distance=f.distance.value===""?null:Number(f.distance.value),duration=preciseMinutes??Number(f.duration.value);
  $("trip-average-speed").value=distance!==null&&distance>=0&&duration>0?(distance*60/duration).toFixed(1):"";
  status.textContent=message;
}
const arrivalKeys=["endLatitude","endLongitude","endAccuracy","endCapturedAt"];
function renderArrival(){
  const f=form.elements,lat=f.endLatitude.value,lon=f.endLongitude.value,accuracy=f.endAccuracy.value;
  $("arrival-gps-status").textContent=lat!==""&&lon!==""?
     "Arrival location captured · ±"+Math.round(Number(accuracy))+" m · recorded at "+new Date(f.endCapturedAt.value).toLocaleString():
    "No arrival GPS captured. Enter destination PIN manually if known.";
  $("clear-arrival-gps").disabled=lat===""&&lon==="";
}
$("clear-arrival-gps").addEventListener("click",()=>{arrivalKeys.forEach(k=>form.elements[k].value="");renderArrival();});
$("use-tracked-time").addEventListener("change",()=>{syncRecordedTime(true);refreshTripTiming();});
function trackedDistance(tracking){
  if(!tracking||tracking.gpsFixCount<2)return null;
  if(tracking.estimatedDistanceKm===0&&tracking.gpsGapCount>0)return null;
  return tracking.estimatedDistanceKm;
}
function autoPlace(which,value){
  const f=form.elements,key=which==="start"?"origin":"destination";
  f[key].value=value;$("automatic-"+key+"-value").value=value;
}
function placeField(which){
  return $("automatic-"+(which==="start"?"origin":"destination")+"-value");
}
function validPlaceName(value){
  const name=String(value??"").trim();
  return !!name&&name.length<=120&&!/^(?:GPS\s+)?[+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?$/i.test(name);
}
function unresolvedEndpoints(d){
  return [["start",d?.startPoint],["end",d?.endPoint]].filter(([which])=>!validPlaceName(placeField(which).value));
}
function renderPlaceLookupStatus(d,message=""){
  const unresolved=unresolvedEndpoints(d);
  const status=$("automatic-place-status"),retry=$("automatic-place-retry-wrap");
  status.hidden=!message;status.textContent=message;
  retry.hidden=endpointLookupPending||!unresolved.some(([,p])=>!!p);
  $("automatic-place-retry").disabled=endpointLookupPending;
}
function populateEndpointNames(d,generation){
  const version=++endpointLookupVersion;
  const current=()=>dialog.open&&finishingDashboardTrip&&dashboardTrip===d&&formGeneration===generation&&version===endpointLookupVersion;
  const pending=unresolvedEndpoints(d).filter(([,p])=>!!p);
  if(!pending.length){
    endpointLookupPending=false;
    renderPlaceLookupStatus(d,unresolvedEndpoints(d).length?"Enter the location name for any endpoint without GPS.":"");return Promise.resolve();
  }
  endpointLookupPending=true;renderPlaceLookupStatus(d,"Looking up location names…");
  const errors=[];
  return Promise.all(pending.map(async([which,point])=>{
    try{
      const result=await lookupEndpoint(point.lat,point.lon);
      if(!current())return;
      // Never overwrite a name the user entered while the lookup was running.
      if(!validPlaceName(placeField(which).value)&&validPlaceName(result?.place))autoPlace(which,result.place.trim());
      if(typeof result?.pincode==="string"&&/^[1-9][0-9]{5}$/.test(result.pincode))form.elements[which+"Pincode"].value=result.pincode;
    }catch(error){if(current())errors.push(error.message);}
  })).then(()=>{
    if(!current())return;
    endpointLookupPending=false;
    const unresolved=unresolvedEndpoints(d);
    if(!unresolved.length){renderPlaceLookupStatus(d);return;}
    const message=unresolved.some(([,p])=>!!p)?"Location name lookup unavailable. Enter the name or retry."+(errors.length?" "+errors[0]:""):"Enter the location name for any endpoint without GPS.";
    renderPlaceLookupStatus(d,message);
  });
}
for(const [which,key] of [["start","origin"],["end","destination"]]){
  placeField(which).addEventListener("input",()=>{
    const value=placeField(which).value;form.elements[key].value=value;
    if(finishingDashboardTrip&&!endpointLookupPending){
      const d=dashboardTrip;
      renderPlaceLookupStatus(d,unresolvedEndpoints(d).length?"Enter the missing location name or retry lookup.":"");
    }
  });
}
$("automatic-place-retry").addEventListener("click",()=>{
  if(finishingDashboardTrip&&dashboardTrip&&!endpointLookupPending)void populateEndpointNames(dashboardTrip,formGeneration);
});
function setTripFormMode(automatic){
  const f=form.elements;
  for(const id of ["manual-origin","manual-destination","manual-road-type","manual-odometer-start","manual-odometer-end","gps-capture","arrival-gps"])$(id).hidden=automatic;
  for(const id of ["automatic-origin","automatic-destination"])$(id).hidden=!automatic;
  $("automatic-place-status").hidden=true;$("automatic-place-retry-wrap").hidden=true;
  for(const id of ["automatic-origin-value","automatic-destination-value"]){
    $(id).disabled=!automatic;$(id).required=automatic;
  }
  $("origin-choice").disabled=automatic;
  for(const checkbox of $("destination-options").querySelectorAll("input")){
    checkbox.disabled=automatic;if(automatic)checkbox.setCustomValidity("");
  }
  if(!automatic){endpointLookupVersion++;endpointLookupPending=false;}
  if(automatic){
    f.origin.required=false;f.destination.required=false;
    $("custom-origin").hidden=true;$("custom-destination").hidden=true;
    f.roadType.value="Unknown";f.odometerStart.value="";f.odometerEnd.value="";
    $("tracking-time-choice").hidden=true;
  }else{syncOriginChoice();syncDestinationChoice();}
  f.routeName.readOnly=automatic;f.distance.readOnly=automatic;
  f.distance.required=!automatic&&!formTracking;
  f.distance.min=formTracking?"0":"0.1";
  $("trip-form-intro").textContent=automatic?"Review the recorded trip, select your vehicle and save. Use only while safely parked.":"Complete trip details after arrival. Use only while safely parked.";
}
function openTripTiming(trip,fromDashboard=false){
  legacyTripTiming=Boolean(trip&&!trip.endDate&&!trip.endTime);
  finishingDashboardTrip=!!fromDashboard;formTracking=null;
  const f=form.elements;
  if(fromDashboard){
    const d=dashboardTrip;
    try{formTracking=A.normalizeTracking(d.metadata());}catch(error){notice("Recorded timing could not be validated: "+error.message+". The trip was preserved on the dashboard.",true);}
    f.date.value=A.localDate(d.start);f.time.value=tripClockTime(d.start);
    f.endDate.value=A.localDate(d.end);f.endTime.value=tripClockTime(d.end);
    window.DriveGPS.open({...Tracker.endpoint(d.startPoint,"start"),startPincode:d.startPin||""});
    const destination=Tracker.endpoint(d.endPoint,"end");
    arrivalKeys.forEach(k=>f[k].value=destination[k]??"");f.endPincode.value=d.endPin||"";
    const measured=trackedDistance(formTracking);
    f.distance.value=measured===null?"":String(measured);
    f.routeName.value=LiveRoutes.session?.routeName||LiveRoutes.session?.route||Recovery.current?.route||"";
    // Names are looked up after the form opens. The captured coordinates stay
    // in hidden data fields and are never substituted into the name fields.
    endpointLookupVersion++;endpointLookupPending=false;
    autoPlace("start","");autoPlace("end","");
  }else{
    formTracking=trip?.tracking?A.normalizeTracking(trip.tracking):null;
    window.DriveGPS.open(trip);
  }
  $("tracking-time-choice").hidden=!formTracking;
  $("use-tracked-time").checked=!!formTracking&&(fromDashboard||trip?.useTrackedTime===true);
  syncRecordedTime(true);
  $("gps-start-capture").hidden=fromDashboard||!!formTracking;
  const gpsHint=document.querySelector("#gps-capture .hint");
  if(gpsHint)gpsHint.textContent=(fromDashboard||formTracking)?"Only the GPS point obtained at Start Trip is recorded here. Check the PIN; arrival GPS is shown separately.":
    "While parked, capture your current GPS position before departure. Coordinates are sent through Render to Geoapify for a PIN-code suggestion.";
  if(fromDashboard)$("gps-draft-status").textContent=dashboardTrip.startPoint?"Departure GPS captured. Verify the PIN before saving.":"No departure GPS was captured. Enter the start PIN manually.";
  $("distance-hint").textContent=formTracking?
    (formTracking.gpsFixCount<2||formTracking.estimatedDistanceKm<0.1?"No reliable positive GPS distance. Enter the actual distance or both odometer readings.":"GPS estimate: "+formTracking.estimatedDistanceKm.toFixed(2)+" km; "+formTracking.gpsGapCount+" detected gap(s)/jump(s). Verify distance or use both odometer readings."):
    "Enter distance directly, or use both odometer readings. Driving time excludes breaks.";
  setTripFormMode(fromDashboard);
  if(fromDashboard){
    const d=trackedDistance(formTracking);
    $("distance-hint").textContent=d===null?"GPS distance unavailable. The trip can still be saved without distance or average speed.":"Recorded GPS distance estimate"+(formTracking.gpsGapCount?" (may be incomplete; "+formTracking.gpsGapCount+" tracking gap(s))":"")+".";
  }
  renderArrival();refreshTripTiming();
}
form.addEventListener("input", e=>{
  if (["date","time","endDate","endTime","breakMinutes","distance","duration","odometerStart","odometerEnd"].includes(e.target.name))
    refreshTripTiming();
});
function unsavedStartedTrip() {
  return dialog.open && !editing && Boolean(form.elements.date.value && form.elements.time.value);
}
window.addEventListener("beforeunload",e=>{
  if(unsavedStartedTrip()||(dashboardTrip&&Recovery.warning.startsWith("Device checkpoint storage failed"))) { e.preventDefault(); e.returnValue=""; }
});

function openTrip(trip, fromDashboard=false){if(!trip&&!fromDashboard)return;if(!connected){navigate("settings");notice("Connect to Databricks before recording trips.",true);return;}editing=trip||null;form.reset();$("form-title").textContent=fromDashboard?"Complete trip":"Edit trip";$("form-error").hidden=true;const now=new Date();form.elements.date.value=A.localDate(now);form.elements.time.value=String(now.getHours()).padStart(2,"0")+":"+String(now.getMinutes()).padStart(2,"0");formGeneration++;form.elements.vehicle.value=fromDashboard?"":trips.length?sorted(trips)[0].vehicle:"";if(trip)for(const [k,v] of Object.entries(trip)){if(form.elements.namedItem(k))form.elements.namedItem(k).value=v??"";}syncOriginChoice();
syncDestinationChoice();
syncVehicleChoice();
openTripTiming(trip,fromDashboard);dialog.showModal();
if(fromDashboard)populateEndpointNames(dashboardTrip,formGeneration);}
function canCloseTrip(){
  if(busy)return false;
  if(finishingDashboardTrip&&dashboardTrip)
    return confirm("Close trip details? Start and end times will remain on the dashboard, but unsaved entry fields will be discarded.");
  return !unsavedStartedTrip()||confirm("Discard unsaved trip details?");
}
function closeTrip(){if(canCloseTrip())dialog.close();}
function calcDistance(){const a=form.elements.odometerStart.value,b=form.elements.odometerEnd.value;if(a!==""&&b!==""&&Number(b)>Number(a)){form.elements.distance.value=(Number(b)-Number(a)).toFixed(1);}}
form.elements.odometerStart.addEventListener("input",calcDistance);form.elements.odometerEnd.addEventListener("input",calcDistance);
form.addEventListener("submit",async e=>{e.preventDefault();$("form-error").hidden=true;const btn=$("save-trip");btn.disabled=true;try{if(finishingDashboardTrip){
  if(!dashboardTrip||dashboardTrip.phase!=="finished"||!formTracking)throw Error("Recorded trip is unavailable. Return to the dashboard and reopen trip details.");
  if(!form.elements.routeName.value.trim())throw Error("Recorded route is unavailable. Return to the dashboard and reopen trip details.");
  for(const [which,key] of [["start","origin"],["end","destination"]]){
    const name=placeField(which).value.trim();
    if(!validPlaceName(name))throw Error("Enter a location name for "+key+" (not latitude/longitude).");
    form.elements[key].value=name;
  }
  form.elements.roadType.value=form.elements.vehicle.value.toLowerCase()==="train"?"Rail":"Unknown";
}
refreshTripTiming(true);const record=A.normalize({...editing,...Object.fromEntries(new FormData(form)),tracking:formTracking,useTrackedTime:usesTrackedTime(),id:editing?.id??(finishingDashboardTrip?dashboardTrip.id:id()),sample:editing?.sample??false});const updated=trips.filter(t=>t.id!==record.id).concat(record);await persist(updated);window.DriveGPS.afterSave();if(finishingDashboardTrip){Recovery.capture(dashboardTrip,LiveRoutes.session?.route,true);Recovery.retire();dashboardTrip.discard();dashboardTrip=null;finishingDashboardTrip=false;renderDashboardTripTiming();}dialog.close();notice(editing?"Trip updated in Databricks.":"Trip saved to Databricks.");}catch(error){$("form-error").textContent=error.message;$("form-error").hidden=false;}finally{btn.disabled=false;}});
$("close-dialog").onclick=closeTrip;$("cancel-trip").onclick=closeTrip;dialog.addEventListener("cancel",e=>{if(!canCloseTrip())e.preventDefault()});$("period").onchange=renderDashboard;$("search").oninput=renderTrips;$("road-filter").onchange=renderTrips;
document.addEventListener("click",async e=>{const b=e.target.closest("button");if(!b)return;if(b.dataset.view)navigate(b.dataset.view);if(b.dataset.goto)navigate(b.dataset.goto);if(b.dataset.edit){const t=trips.find(x=>x.id===b.dataset.edit);if(t)openTrip(t);}if(b.dataset.delete){const t=trips.find(x=>x.id===b.dataset.delete);if(t&&confirm("Delete this trip?")){try{await persist(trips.filter(x=>x.id!==t.id));notice("Trip deleted from Databricks.");}catch(error){notice(error.message,true);}}}});
function download(name,data,type){const url=URL.createObjectURL(new Blob([data],{type}));const a=document.createElement("a");a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function csvCell(x){let s=String(x??"");if(/^[\s]*[=+\-@]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"';}
$("export-csv").onclick=()=>{const keys=["routeName","date","time","endDate","endTime","origin","destination","vehicle","roadType","odometerStart","odometerEnd","distance","duration","breakMinutes","continuousMinutes","maxSpeed","traffic","fuel","fuelCost","otherCost","fatigue","notes","sample","startLatitude","startLongitude","startAccuracy","startCapturedAt","startPincode","endLatitude","endLongitude","endAccuracy","endCapturedAt","endPincode","useTrackedTime","tracking"];download("driving-trips.csv","\uFEFF"+[keys.join(","),...sorted(trips).map(t=>keys.map(k=>csvCell(k==="tracking"&&t[k]?JSON.stringify(t[k]):t[k])).join(","))].join("\r\n"),"text/csv;charset=utf-8");};
$("backup").onclick=()=>download("driving-backup.json",JSON.stringify({version:1,trips},null,2),"application/json");
$("import-file").onchange=async e=>{const file=e.target.files[0];if(!file)return;try{if(file.size>15*1024*1024)throw Error("Backup file exceeds 15 MB.");const raw=JSON.parse(await file.text());if(raw.version!==1)throw Error("Unsupported backup version.");const incoming=parseRecords(raw.trips);if(!confirm("Merge "+incoming.length+" trip(s) into Databricks? Matching IDs will be updated."))return;const map=new Map(trips.map(t=>[t.id,t]));incoming.forEach(t=>map.set(t.id,t));await persist([...map.values()]);notice("Backup imported.");}catch(error){notice(error.message,true);}finally{e.target.value="";}};
$("sample").onclick=async()=>{if(trips.some(t=>t.sample)){notice("Sample trips are already present.");return;}const rows=[["Pune","Mumbai",155,180,"Highway",10,1050],["Pune","Kothrud",12,36,"City",1.1,115],["Pune","Satara",112,135,"Highway",7.6,790],["Satara","Pune",113,140,"Mixed",7.5,780],["Pune","Hinjewadi",25,65,"City",2,210],["Pune","Mumbai",156,190,"Highway",10.2,1070],["Mumbai","Pune",159,195,"Highway",10.1,1060]];try{const demo=rows.map((r,i)=>{const d=new Date();d.setDate(d.getDate()-(rows.length-1-i));return A.normalize({id:id(),date:A.localDate(d),time:i%2?"17:00":"08:30",origin:r[0],destination:r[1],distance:r[2],duration:r[3],roadType:r[4],fuel:r[5],fuelCost:r[6],vehicle:"Sample car",breakMinutes:i%2?15:0,continuousMinutes:i%2?Math.min(90,r[3]):r[3],fatigue:i%3?"Low":"Moderate",sample:true});});await persist([...trips,...demo]);notice("Seven sample trips added. They are included in the analysis until removed.");}catch(error){notice(error.message,true);}};
$("remove-sample").onclick=async()=>{try{await persist(trips.filter(t=>!t.sample));notice("Sample trips removed.");}catch(error){notice(error.message,true);}};
function showRegistration(){
  const d=$("registration-dialog");
  if(!d.open){$("registration-error").hidden=true;d.showModal();}
}
function closeRegistration(){
  const d=$("registration-dialog");
  if(d.open)d.close();
  $("registration-form").reset();
  $("registration-error").hidden=true;
}
$("registration-dialog").addEventListener("cancel",e=>e.preventDefault());
$("registration-form").addEventListener("submit",async e=>{
  e.preventDefault();
  if(busy||registrationState!=="required"||!Recovery.device)return;
  const err=$("registration-error"),button=$("register-device");
  const body={deviceId:Recovery.device,name:$("registration-name").value.trim(),
    mobile:$("registration-mobile").value.trim(),city:$("registration-city").value.trim()};
  if(!body.name||!body.mobile||!body.city){err.textContent="Enter your name, mobile number and city.";err.hidden=false;return;}
  busy=true;button.disabled=true;button.textContent="Registering…";err.hidden=true;
  let success=false;
  try{
    const result=await request("registration","POST",body);
    if(result?.registered!==true)throw Error("Registration was not confirmed. Please retry.");
    registrationState="registered";closeRegistration();success=true;
  }catch(error){
    if(error.status===401){
      connected=false;token="";remembered=false;authState="required";
      // Retain unsaved form contents in memory until the user signs in again.
      $("registration-dialog").close();navigate("settings");
      notice("Sign in again, then finish registration.",true);
    }else{err.textContent=error.message;err.hidden=false;}
  }finally{busy=false;button.disabled=false;button.textContent="Register and continue";render();}
  if(success)await connectServer(false);
});
async function connectServer(automatic=false){
  if(busy)return;
  const input=$("server-token"),supplied=automatic?"":input.value.trim();
  let access=supplied||token, usingCookie=!access&&!NATIVE_API, issued=false;
  if(NATIVE_API&&!access){
    authState="required";render();navigate("settings");
    notice("Enter the access token to connect this app.",true);return;
  }
  busy=true;if(automatic)authState="checking";render();
  try{
    if(supplied&&!NATIVE_API&&$("remember-device").checked){
      await request("session","POST",{},supplied);
      token="";access="";usingCookie=true;issued=true;remembered=true;
    }
    if(!Recovery.device)throw Error("Device storage is unavailable. Enable persistent browser storage and reopen the app.");
    const path="registration?deviceId="+encodeURIComponent(Recovery.device);
    let status;
    try{status=await request(path,"GET",undefined,access);}
    catch(error){
      // Some private browsers block persistent cookies. Authenticate in memory
      // for the current session rather than repeatedly submitting the token.
      if(!issued||error.status!==401)throw error;
      status=await request(path,"GET",undefined,supplied);
      access=supplied;usingCookie=false;remembered=false;
    }
    if(typeof status?.registered!=="boolean")throw Error("Invalid registration response.");
    token=usingCookie?"":access;remembered=usingCookie;authState="signed";
    input.value="";
    registrationState=status.registered?"registered":"required";
    if(!status.registered){
      connected=false;trips=[];navigate("settings");
      showRegistration();
      return;
    }
    closeRegistration();
    const data=await request("trips","GET",undefined,access);
    if(!Number.isSafeInteger(data.revision)||data.revision<0)throw Error("Invalid journal revision.");
    const list=parseRecords(data.trips);
    revision=data.revision;trips=list;connected=true;
    await Recovery.check(list.map(t=>t.id));checkpointQueueStats();
    navigate("dashboard");notice("Connected. Loaded "+trips.length+" trip(s) from Databricks."+(!usingCookie&&issued?" Browser did not retain sign-in; connected for this session.":""));
  }catch(error){
    connected=false;
    if(error.status===401){token="";remembered=false;authState="required";trips=[];input.value="";
      if($("registration-dialog").open)$("registration-dialog").close();
      navigate("settings");notice("Sign in once using your application access token.",automatic?false:true);
    }else{
      if(issued&&authState!=="signed"){authState="signed";token="";remembered=true;input.value="";}
      else if(authState!=="signed")authState="unknown";
      navigate("settings");notice("Could not connect: "+error.message+" Retry the connection.",true);
    }
  }finally{busy=false;render();}
}
$("connect-server").onclick=()=>void connectServer(false);
$("server-token").addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();void connectServer(false);}});
$("disconnect-server").onclick=async()=>{
  if(busy)return;
  if(dashboardTrip){notice("Complete or discard the current trip before signing out.",true);return;}
  busy=true;render();
  try{
    if(!NATIVE_API)await request("logout","POST",{},"");
    Recovery.release();connected=false;token="";remembered=false;authState="required";revision=0;trips=[];$("server-token").value="";
    placeLookups.clear();window.DriveGPS.clearDraft();
    navigate("settings");notice(NATIVE_API?"Signed out.":"Signed out. This browser's saved sign-in was removed.");
  }catch(error){notice("Unable to sign out: "+error.message+". Retry when online.",true);}
  finally{busy=false;render();}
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

render();navigate(NATIVE_API?"settings":"dashboard");void connectServer(true);
