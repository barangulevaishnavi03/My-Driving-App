/* Foreground 1-minute GPS samples and route-triggered alarm logs.
   All acknowledged records are stored in Databricks; unsent events are tab-memory only. */
(function(root){
"use strict";
const MAX_QUEUE=2000, MAX_MINUTE=14*24*60, RETRY_MS=15000;
const $=id=>root.document.getElementById(id);
const rad=n=>n*Math.PI/180;
function kmBetween(a,b){
  const h=Math.sin(rad(b.latitude-a.latitude)/2)**2+
    Math.cos(rad(a.latitude))*Math.cos(rad(b.latitude))*Math.sin(rad(b.longitude-a.longitude)/2)**2;
  return 6371.0088*2*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
}
function samplePoint(tracker,now){
  const p=tracker?.live,start=+tracker?.start;
  if(tracker?.phase!=="running"||!tracker.start||!p||
    ![p.lat,p.lon,p.accuracy,p.t,start].every(Number.isFinite)||
    p.t<start||p.t>now+5000||now-p.t>15000||p.accuracy<0||p.accuracy>100||
    Math.abs(p.lat)>90||Math.abs(p.lon)>180)return null;
  const parsedSpeed=tracker.speedReading?.(now)?.value;
  const speed=Number.isFinite(parsedSpeed)&&parsedSpeed>=0&&parsedSpeed<=250?parsedSpeed:null;
  return {latitude:p.lat,longitude:p.lon,accuracyM:p.accuracy,capturedAt:new Date(p.t).toISOString(),speedKmh:speed,t:p.t};
}
function alarmMatches(point,alarms,seen){
  if(point.accuracyM>50)return [];
  return alarms.filter(a=>!seen.has(a.id)).map(a=>({alarm:a,distanceKm:kmBetween(point,a)}))
    .filter(x=>x.distanceKm<=x.alarm.radiusKm);
}
const text=(el,s)=>{if(el.textContent!==s)el.textContent=s;};
function node(tag,content,className){
  const n=root.document.createElement(tag);if(content!==undefined)n.textContent=content;
  if(className)n.className=className;return n;
}
class LiveRoutes{
  constructor({request,now=()=>Date.now(),timer=true}){
    this.request=request;this.now=now;this.connected=false;this.busy=false;this.working=false;
    this.config=null;this.session=null;this.tracker=null;this.queue=[];this.logs=[];this.sending=false;
    this.retryAt=0;this.error="";this.missed=0;this.configMessage="Load a named route to enable its GPS alarms.";
    if(root.document){
      $("route-name-input").addEventListener("input",()=>{
        this.config=null;this.configMessage=$("route-name-input").value.trim()?"Load this route before starting.":"No named route selected; GPS samples will still be saved.";
        this.renderDefinitions();this.renderLogs();this.renderControls();
      });
      $("route-load").addEventListener("click",()=>void this.loadRoute());
      $("route-add-alarm").addEventListener("click",()=>void this.addAlarm());
      $("route-retry").addEventListener("click",()=>{this.retryAt=0;void this.flush();});
      root.addEventListener("beforeunload",e=>{if(this.queue.length){e.preventDefault();e.returnValue="";}});
    }
    if(timer)root.setInterval(()=>{void this.flush();},3000);
  }
  hasUI(){return !!root.document;}
  render(tracker,connected,busy){
    const wasConnected=this.connected,previousTracker=this.tracker;
    this.tracker=tracker;this.connected=!!connected;this.busy=!!busy;
    if(wasConnected&&!connected&&!tracker){
      this.config=null;this.logs=this.logs.filter(x=>x.state==="pending");
      this.configMessage="Reconnect and load the route.";
      this.renderDefinitions();this.renderLogs();
    }
    if(tracker&&this.session?.id===tracker.id)this.observe(tracker);
    if(previousTracker!==tracker)this.renderLogs();
    this.renderControls();this.renderStatus();
    if(connected&&!wasConnected){this.retryAt=0;void this.flush();}
  }
  renderControls(){
    if(!this.hasUI())return;
    const locked=!!this.tracker, canEdit=this.connected&&!locked&&!this.busy&&!this.working;
    $("route-data").hidden=!this.connected;
    $("route-name-input").disabled=!canEdit;
    $("route-load").disabled=!canEdit||!$("route-name-input").value.trim();
    for(const id of ["route-alarm-name","route-alarm-lat","route-alarm-lon","route-alarm-radius","route-add-alarm"])
      $(id).disabled=!canEdit||!this.config;
    for(const b of $("route-alarms-list").querySelectorAll("button"))b.disabled=!canEdit;
    $("route-retry").disabled=!this.connected||!this.queue.length||this.sending;
    text($("route-config-status"),locked&&this.session?
      "Active route: "+this.session.routeName+" · "+this.session.alarms.length+" alarm(s)":this.configMessage);
  }
  prepareStart(){
    const typed=this.hasUI()?$("route-name-input").value.trim():"";
    if(this.working||typed&&(!this.config||this.config.routeName!==typed)){
      this.configMessage=this.working?"Wait for route setup to finish.":"Load the route name first, or clear it for GPS-only recording.";
      this.renderControls();return false;
    }
    return true;
  }
  start(tracker){
    const c=this.config;
    this.session={id:tracker.id,route:c?.routeName||"",routeName:c?.routeName||"Unassigned",
      routeKey:c?.routeKey||"unassigned",alarms:(c?.alarms||[]).map(a=>({...a})),
      seen:new Set(),lastMinute:-1,lastFix:-Infinity,savedLocations:0,loggedAlarms:0};
    this.configMessage="GPS recording ready.";
    if(!this.queue.length){this.error="";this.missed=0;}
    this.renderStatus();
  }
  observe(tracker){
    const s=this.session,p=samplePoint(tracker,this.now());
    if(!s||!p||p.t<=s.lastFix)return;
    s.lastFix=p.t;
    const minute=Math.floor((p.t-(+tracker.start))/60000);
    if(minute<0||minute>=MAX_MINUTE)return;
    const sample=minute>s.lastMinute;
    const hits=alarmMatches(p,s.alarms,s.seen);
    if(!sample&&!hits.length)return;
    if(this.queue.length>=MAX_QUEUE){
      if(sample){s.lastMinute=minute;this.missed++;}
      this.error="GPS upload queue is full. Some points/alarms may be missed; reconnect and retry.";
      this.renderStatus();return;
    }
    if(sample)s.lastMinute=minute;
    const {t,...point}=p;
    const entry={routeKey:s.routeKey,body:{route:s.route,tripId:s.id,startedAt:tracker.start.toISOString(),
      point,saveLocation:sample,alarmIds:hits.map(x=>x.alarm.id)},minute,hits};
    for(const hit of hits){
      const a=hit.alarm;s.seen.add(a.id);
      this.logs.unshift({routeKey:s.routeKey,tripId:s.id,alarmId:a.id,name:a.name,radiusKm:a.radiusKm,
        distanceKm:hit.distanceKm,capturedAtMs:p.t,state:"pending"});
    }
    this.queue.push(entry);this.trimLogs();this.renderLogs();this.renderStatus();void this.flush();
  }
  trimLogs(){
    // Pending entries remain visible; only the most recent confirmed events are retained in the UI.
    const pending=this.logs.filter(x=>x.state==="pending");
    this.logs=[...pending,...this.logs.filter(x=>x.state!=="pending").slice(0,100)]
      .sort((a,b)=>b.capturedAtMs-a.capturedAtMs);
  }
  async flush(){
    if(this.sending||!this.connected||!this.queue.length||this.now()<this.retryAt)return;
    this.sending=true;this.renderControls();
    try{
      while(this.connected&&this.queue.length){
        const entry=this.queue[0];let result;
        try{
          result=await this.request("live-route/events","POST",entry.body);
          if(result?.locationSaved!==entry.body.saveLocation||
            !Array.isArray(result.recordedAlarmIds)||!Array.isArray(result.rejectedAlarmIds))
            throw Error("Unexpected GPS log response.");
          const acknowledged=new Set([...result.recordedAlarmIds,...result.rejectedAlarmIds]);
          if(entry.body.alarmIds.some(id=>!acknowledged.has(id)))throw Error("Alarm confirmation incomplete.");
        }catch(error){
          if(error.status===400){
            // A rejected request cannot be fixed by retrying; unblock later samples.
            this.queue.shift();
            if(entry.body.saveLocation)this.missed++;
            this.markLogs(entry,[],entry.body.alarmIds);
            this.error="A GPS event was rejected: "+error.message;
            continue;
          }
          this.retryAt=this.now()+RETRY_MS;
          this.error="Databricks upload pending: "+error.message;
          break;
        }
        this.queue.shift();
        if(this.session?.id===entry.body.tripId){
          if(result.locationSaved)this.session.savedLocations++;
          this.session.loggedAlarms+=result.recordedAlarmIds.length;
        }
        this.markLogs(entry,result.recordedAlarmIds,result.rejectedAlarmIds);
        this.error=result.rejectedAlarmIds.length?"An alarm was rejected (disabled or outside its radius).":"";
        this.renderStatus();
      }
    }finally{
      this.sending=false;this.trimLogs();this.renderLogs();this.renderControls();this.renderStatus();
    }
  }
  markLogs(entry,saved,rejected){
    for(const log of this.logs){
      if(log.tripId!==entry.body.tripId||!entry.body.alarmIds.includes(log.alarmId))continue;
      if(saved.includes(log.alarmId))log.state="saved";
      if(rejected.includes(log.alarmId))log.state="rejected";
    }
    this.renderLogs();
  }
  async loadRoute(){
    if(!this.connected||this.tracker||this.working)return;
    const typed=$("route-name-input").value.trim();if(!typed)return;
    this.working=true;this.config=null;this.configMessage="Loading route alarms from Databricks…";this.renderControls();
    try{
      const data=await this.request("live-route?route="+encodeURIComponent(typed),"GET");
      this.applyConfig(data);
    }catch(e){this.configMessage="Could not load route: "+e.message;}
    finally{this.working=false;this.renderDefinitions();this.renderLogs();this.renderControls();}
  }
  applyConfig(data){
    if(!data||typeof data.routeName!=="string"||typeof data.routeKey!=="string"||
      !Array.isArray(data.alarms)||!Array.isArray(data.logs))throw Error("Unexpected route configuration.");
    this.config=data;$("route-name-input").value=data.routeName;
    this.configMessage="Route loaded: "+data.routeName+" · "+data.alarms.length+" enabled alarm(s).";
    for(const l of data.logs){
      const existing=this.logs.find(x=>x.tripId===l.tripId&&x.alarmId===l.alarmId);
      if(existing)existing.state="saved";
      else this.logs.push({...l,routeKey:data.routeKey,state:"saved"});
    }
    this.trimLogs();
  }
  async addAlarm(){
    if(!this.connected||this.tracker||this.working||!this.config)return;
    const name=$("route-alarm-name").value.trim(),lat=$("route-alarm-lat").value.trim(),lon=$("route-alarm-lon").value.trim();
    const latitude=Number(lat),longitude=Number(lon),radiusKm=Number($("route-alarm-radius").value);
    if(!name||!lat||!lon||!Number.isFinite(latitude)||Math.abs(latitude)>90||!Number.isFinite(longitude)||Math.abs(longitude)>180){
      this.configMessage="Enter an alarm name and valid decimal latitude and longitude.";this.renderControls();return;
    }
    this.working=true;this.configMessage="Saving alarm…";this.renderControls();
    try{
      this.applyConfig(await this.request("route-alarms","POST",{route:this.config.routeName,name,latitude,longitude,radiusKm}));
      for(const id of ["route-alarm-name","route-alarm-lat","route-alarm-lon"])$(id).value="";
    }catch(e){this.configMessage="Alarm save failed: "+e.message;}
    finally{this.working=false;this.renderDefinitions();this.renderLogs();this.renderControls();}
  }
  async disableAlarm(id){
    if(!this.connected||this.tracker||this.working||!this.config)return;
    if(!root.confirm("Disable this alarm for future trips? Existing alarm logs will be kept."))return;
    this.working=true;this.configMessage="Disabling alarm…";this.renderControls();
    try{this.applyConfig(await this.request("route-alarms/disable","POST",{route:this.config.routeName,alarmId:id}));}
    catch(e){this.configMessage="Alarm could not be disabled: "+e.message;}
    finally{this.working=false;this.renderDefinitions();this.renderLogs();this.renderControls();}
  }
  renderDefinitions(){
    if(!this.hasUI())return;
    const list=$("route-alarms-list");list.replaceChildren();
    const alarms=this.config?.alarms||[];
    if(!alarms.length){list.append(node("p","No enabled alarms for this route.","hint"));return;}
    for(const a of alarms){
      const row=node("div",undefined,"route"),description=node("div");
      description.append(node("strong",a.name+" · "+a.radiusKm+" km"),node("p",a.latitude.toFixed(6)+", "+a.longitude.toFixed(6)));
      const button=node("button","Disable","secondary");button.type="button";
      button.addEventListener("click",()=>void this.disableAlarm(a.id));
      row.append(description,button);list.append(row);
    }
  }
  renderLogs(){
    if(!this.hasUI())return;
    const key=this.tracker&&this.session?this.session.routeKey:this.config?.routeKey;
    const list=$("route-alarm-logs");list.replaceChildren();
    const logs=this.logs.filter(x=>x.routeKey===key).slice(0,30);
    if(!logs.length){list.append(node("p","No alarm logs for this route yet.","hint"));text($("route-alarm-notice"),"");$("route-alarm-notice").hidden=true;return;}
    for(const l of logs){
      const row=node("div",undefined,"route"),description=node("div");
      description.append(node("strong",l.name+" · "+l.radiusKm+" km alarm"),
        node("p",l.distanceKm.toFixed(2)+" km away · "+new Date(l.capturedAtMs).toLocaleString()));
      row.append(description,node("span",l.state==="saved"?"Saved":l.state==="pending"?"Pending":"Not saved"));
      list.append(row);
    }
    const latest=logs.find(x=>x.tripId===this.session?.id);
    const banner=$("route-alarm-notice");
    banner.hidden=!latest;
    if(latest)text(banner,"GPS alarm: "+latest.name+" — "+latest.distanceKm.toFixed(2)+" km away ("+(latest.state==="saved"?"saved to Databricks":latest.state==="pending"?"saving…":"not saved")+")");
  }
  renderStatus(){
    if(!this.hasUI())return;
    const s=this.session;
    const info=s?s.savedLocations+" GPS point(s) saved · "+s.loggedAlarms+" alarm(s) saved for this trip":"GPS points will be saved during an active trip.";
    const pending=this.queue.length?" · "+this.queue.length+" upload(s) pending":"";
    const missed=this.missed?" · "+this.missed+" point(s) not saved":"";
    text($("route-upload-status"),info+pending+missed+(this.error?" · "+this.error:""));
  }
}
const api={create:options=>new LiveRoutes(options),LiveRoutes,kmBetween,samplePoint,alarmMatches};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveLiveRoutes=api;
})(typeof window!=="undefined"?window:globalThis);
