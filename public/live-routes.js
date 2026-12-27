/* Foreground 1-minute GPS samples and route-triggered alarm logs.
   All acknowledged records are stored in Databricks; unsent events use a temporary device queue. */
(function(root){
"use strict";
const MAX_QUEUE=2000, MAX_MINUTE=14*24*60, RETRY_MS=15000;
const GPS_QUEUE_PREFIX="myDriving.pendingGps.v1.";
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
function alarmRows(rows){
  if(!Array.isArray(rows)||rows.length<1||rows.length>20)throw Error("Enter 1 to 20 alarm locations.");
  const entries=new Map();
  for(const row of rows){
    const name=typeof row.name==="string"?row.name.trim():"";
    if(!name||name.length>80||!Number.isFinite(row.latitude)||Math.abs(row.latitude)>90||
       !Number.isFinite(row.longitude)||Math.abs(row.longitude)>180||!["1","5","both"].includes(row.radius))
      throw Error("Enter an alarm name, valid decimal coordinates and a trigger radius.");
    const radii=row.radius==="both"?[5,1]:[Number(row.radius)];
    for(const radiusKm of radii){
      const entry={name,latitude:row.latitude,longitude:row.longitude,radiusKm};
      entries.set(JSON.stringify(entry),entry);
    }
  }
  return [...entries.values()];
}
const text=(el,s)=>{if(el.textContent!==s)el.textContent=s;};
function node(tag,content,className){
  const n=root.document.createElement(tag);if(content!==undefined)n.textContent=content;
  if(className)n.className=className;return n;
}
class LiveRoutes{
  constructor({request,now=()=>Date.now(),timer=true,sound=null}){
    this.sound=sound||(root.DriveAlarmSound?new root.DriveAlarmSound.AlarmSound():null);
    this.lastAlert=null;this.drafts=[];this.draftRouteKey=null;this.draftRouteName="";
    this.request=request;this.now=now;this.connected=false;this.busy=false;this.working=false;
    this.config=null;this.session=null;this.tracker=null;this.queue=[];this.logs=[];this.sending=false;
    this.alarmRevision=0;this.refreshingAlarms=false;this.nextAlarmRefresh=0;
    this.retryAt=0;this.error="";this.missed=0;this.restoreQueue();this.configMessage="Load a named route to enable its GPS alarms.";
    if(root.document){
      $("route-name-input").addEventListener("input",()=>{
        this.config=null;this.configMessage=$("route-name-input").value.trim()?"Load this route before starting.":"Route name is mandatory.";
        this.renderDefinitions();this.renderLogs();this.renderControls();
      });
      $("route-load").addEventListener("click",()=>void this.loadRoute());
      $("route-add-alarm").addEventListener("click",()=>void this.addAlarm());
      $("route-queue-alarm").addEventListener("click",()=>this.queueAlarm());
      $("route-save-alarms").addEventListener("click",()=>void this.saveQueuedAlarms());
      $("route-clear-drafts").addEventListener("click",()=>this.clearDrafts());
      $("route-sound-toggle").addEventListener("click",()=>void this.toggleSound());
      $("route-sound-test").addEventListener("click",()=>void this.testSound());
      this.renderDrafts();this.renderSound();
      $("route-retry").addEventListener("click",()=>{this.retryAt=0;void this.flush();});
      root.addEventListener("beforeunload",e=>{if(this.queue.length||this.drafts.length){e.preventDefault();e.returnValue="";}});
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
    if(tracker&&this.session?.id===tracker.id){this.observe(tracker);this.captureTick(tracker);}
    if(previousTracker!==tracker){
      this.renderLogs();
      if(!tracker)this.sound?.stop();
    }
    this.renderControls();this.renderStatus();
    if(connected&&!wasConnected){this.retryAt=0;this.nextAlarmRefresh=0;void this.flush();}
    if(this.activeAlarmSession()&&this.now()>=this.nextAlarmRefresh)void this.refreshActiveAlarms();
  }
  renderControls(){
    if(!this.hasUI())return;
    const locked=!!this.tracker, active=this.activeAlarmSession(),
      canEdit=this.connected&&!locked&&!this.busy&&!this.working, canManage=this.canManageAlarms();
    $("route-data").hidden=!this.connected;
    $("route-name-input").disabled=!canEdit;
    $("route-load").disabled=active?(!this.connected||this.busy||this.working||this.refreshingAlarms):(!canEdit||!$("route-name-input").value.trim());
    text($("route-load"),active?"Refresh route alarms":"Load route alarms");
    for(const id of ["route-alarm-name","route-alarm-lat","route-alarm-lon","route-alarm-radius","route-add-alarm","route-queue-alarm"])
      $(id).disabled=!canManage;
    for(const b of $("route-alarms-list").querySelectorAll("button"))b.disabled=!canManage;
    const matching=!this.drafts.length||this.draftRouteKey===this.config?.routeKey;
    $("route-save-alarms").disabled=!canManage||!this.drafts.length||!matching;
    $("route-queue-alarm").disabled=!canManage||!matching||this.drafts.length>=20;
    $("route-clear-drafts").disabled=this.working||!this.drafts.length;
    for(const b of $("route-alarm-drafts-list").querySelectorAll("button"))b.disabled=this.working;
    text($("route-alarm-drafts-status"),this.drafts.length?
      this.drafts.length+" queued location(s) for "+this.draftRouteName+" · "+alarmRows(this.drafts).length+" alert threshold(s)"+(matching?" · not yet saved.":" · select the original route to save, or clear the list."):"No locations queued.");
    this.renderSound();
    $("route-retry").disabled=!this.connected||!this.queue.length||this.sending;
    text($("route-config-status"),locked&&this.session?
      "Active route: "+this.session.routeName+" · "+this.session.alarms.length+" alarm(s) · "+this.configMessage:this.configMessage);
  }
  prepareStart(){
    const typed=this.hasUI()?$("route-name-input").value.trim():"";
    if(!typed||this.working||!this.config||this.config.routeName!==typed){
      this.configMessage=!typed?"Route name is mandatory.":this.working?"Wait for route setup to finish.":"Load route alarms before starting.";
      this.renderControls();return false;
    }
    return true;
  }
  start(tracker){
    const c=this.config;
    this.session={id:tracker.id,route:c?.routeName||"",routeName:c?.routeName||"Unassigned",
      routeKey:c?.routeKey||"unassigned",alarms:(c?.alarms||[]).map(a=>({...a})),
      seen:new Set(),alerted:new Set(),lastMinute:-1,lastFix:-Infinity,savedLocations:0,loggedAlarms:0,
      capturedMinutes:new Set(),attempts:new Map(),nextDiagnostic:0,missedMinutes:0,captureBusy:false};
    this.lastAlert=null;this.configMessage="GPS recording ready. Alarms can be managed while parked.";
    this.nextAlarmRefresh=this.now()+60000;
    if(!this.queue.length){this.error="";this.missed=0;}
    this.renderStatus();
  }
  restoreSession(tracker,data){
    this.start(tracker);
    const s=this.session;
    const gps=new Set(data.gpsMinutes||[]),alarms=new Set(data.alarmIds||[]);
    const diagnosed=new Map((data.diagnostics||[]).map(d=>[d.minuteIndex,d.status]));
    s.savedLocations=gps.size;s.loggedAlarms=alarms.size;
    for(const m of data.pendingGps||[])gps.add(m);
    for(const aid of data.pendingAlarms||[])alarms.add(aid);
    for(const d of data.pendingDiagnostics||[])diagnosed.set(d.minuteIndex,d.status);
    for(const q of this.queue){
      if(q.body.tripId!==tracker.id)continue;
      if(q.body.saveLocation&&Number.isInteger(q.minute))gps.add(q.minute);
      for(const aid of q.body.alarmIds||[])alarms.add(aid);
      for(const d of q.body.minutes||[])diagnosed.set(d.minuteIndex,d.status);
    }
    s.capturedMinutes=gps;s.seen=alarms;s.alerted=new Set(alarms);
    s.lastMinute=gps.size?Math.max(...gps):-1;
    s.diagnosedMinutes=new Set(diagnosed.keys());
    s.missedMinutes=[...diagnosed].filter(([m,status])=>status==="missed"&&!gps.has(m)).length;
    this.nextAlarmRefresh=0;
  }
  observe(tracker){
    const s=this.session,p=samplePoint(tracker,this.now());
    if(!s||!p||p.t<=s.lastFix)return;
    s.lastFix=p.t;
    const minute=Math.floor((p.t-(+tracker.start))/60000);
    if(minute<0||minute>=MAX_MINUTE)return;
    const sample=minute>s.lastMinute;
    const hits=alarmMatches(p,s.alarms,s.seen);
    const newAlerts=hits.filter(h=>!s.alerted.has(h.alarm.id));
    if(newAlerts.length){
      for(const h of newAlerts)s.alerted.add(h.alarm.id);
      this.lastAlert={tripId:s.id,capturedAtMs:p.t,hits:newAlerts};
      // Play locally before the database request. Failure or mute never prevents GPS/DB logging.
      try{this.sound?.notify(newAlerts);}catch(_){}
      this.renderSound();
    }
    if(!sample&&!hits.length)return;
    if(this.queue.length>=MAX_QUEUE){
      if(sample){s.attempts.set(minute,{at:this.now(),tries:3,reason:"queue_full"});}
      this.error="GPS upload queue is full. Some points/alarms may be missed; reconnect and retry.";
      this.renderStatus();return;
    }
    if(sample){s.lastMinute=minute;s.capturedMinutes.add(minute);}
    const {t,...point}=p;
    const entry={routeKey:s.routeKey,body:{route:s.route,tripId:s.id,startedAt:tracker.start.toISOString(),
      point,saveLocation:sample,alarmIds:hits.map(x=>x.alarm.id)},minute,hits};
    for(const hit of hits){
      const a=hit.alarm;s.seen.add(a.id);
      this.logs.unshift({routeKey:s.routeKey,tripId:s.id,alarmId:a.id,name:a.name,radiusKm:a.radiusKm,
        distanceKm:hit.distanceKm,capturedAtMs:p.t,state:"pending"});
    }
    this.enqueue(entry);this.trimLogs();this.renderLogs();this.renderStatus();void this.flush();
  }
  restoreQueue(){
    // Each record has its own key, so concurrent tabs do not overwrite a shared array.
    // No application access token or Databricks credential is persisted.
    this.queueStorageWarning="";
    try{
      if(!root.localStorage)throw Error("No storage");
      const keys=[];
      for(let i=0;i<root.localStorage.length;i++){
        const key=root.localStorage.key(i);
        if(key?.startsWith(GPS_QUEUE_PREFIX))keys.push(key);
      }
      for(const key of keys){
        try{
          const item=JSON.parse(root.localStorage.getItem(key));
          if(!item||!item.body||typeof item.body.tripId!=="string"||
              !["live-route/events","live-route/capture-status"].includes(item.endpoint))continue;
          item.storageKey=key;
          this.queue.push(item);
        }catch(_){this.queueStorageWarning="Some queued records could not be restored.";}
      }
      this.queue.sort((a,b)=>(a.queuedAt||0)-(b.queuedAt||0));
    }catch(_){this.queueStorageWarning="Device storage unavailable; pending uploads may be lost on close.";}
  }
  enqueue(entry){
    entry.endpoint=entry.endpoint||"live-route/events";
    entry.queuedAt=this.now();
    entry.storageKey=GPS_QUEUE_PREFIX+(root.crypto?.randomUUID?.()||
      this.now()+"-"+Math.random().toString(36).slice(2));
    try{
      if(!root.localStorage)throw Error("No storage");
      root.localStorage.setItem(entry.storageKey,JSON.stringify(entry));
    }catch(_){this.queueStorageWarning="Device storage unavailable or full; some pending uploads are memory-only.";}
    this.queue.push(entry);
  }
  acknowledge(entry){
    if(entry.storageKey){
      try{root.localStorage?.removeItem(entry.storageKey);}
      catch(_){this.queueStorageWarning="A confirmed upload could not be removed from device storage; retries are safe.";}
    }
    this.queue.shift();
  }
  captureTick(tracker){
    const s=this.session;
    if(!s||!tracker.start||s.id!==tracker.id)return;
    const now=this.now(),start=+tracker.start,clock=tracker.end?+tracker.end:now;
    // Leave a short grace period for location callbacks; do not label the
    // final incomplete trip minute as a missing record.
    const lastCompleted=Math.min(MAX_MINUTE-1,Math.floor((clock-start-(tracker.end?0:15000))/60000)-1);
    const records=[];
    while(s.nextDiagnostic<=lastCompleted&&records.length<100){
      const minute=s.nextDiagnostic++;
      if(s.capturedMinutes.has(minute)||s.diagnosedMinutes?.has(minute))continue;
      const a=start+minute*60000,b=a+60000;
      const breaks=tracker.breaks||[];
      const intervals=tracker.pauseAt!==null&&tracker.pauseAt!==undefined?
        [...breaks,{from:tracker.pauseAt,to:clock}]:breaks;
      const paused=intervals.some(x=>x.from<=a&&x.to>=b);
      const reason=paused?"trip_paused":(s.attempts.get(minute)?.reason||"no_capture_attempt");
      records.push({minuteIndex:minute,status:paused?"paused":"missed",reason});
      if(!paused)s.missedMinutes++;
    }
    if(records.length){
      if(this.queue.length<MAX_QUEUE){
        this.enqueue({endpoint:"live-route/capture-status",routeKey:s.routeKey,
          body:{tripId:s.id,route:s.route,startedAt:tracker.start.toISOString(),
            observedAt:new Date(now).toISOString(),minutes:records}});
        void this.flush();
      }else{
        // Retain diagnostic cursor for later retry if the queue is full.
        s.nextDiagnostic=records[0].minuteIndex;
        s.missedMinutes-=records.filter(x=>x.status==="missed").length;
        this.error="GPS queue full. Reconnect before diagnostics can be uploaded.";
      }
    }
    if(tracker.phase!=="running")return;
    const minute=Math.floor((now-start)/60000);
    if(minute<0||minute>=MAX_MINUTE||s.capturedMinutes.has(minute)||s.captureBusy)return;
    const previous=s.attempts.get(minute);
    if(previous&&(previous.tries>=3||now-previous.at<15000))return;
    const phaseStarted=tracker.phaseStarted;
    const attempt={at:now,tries:(previous?.tries||0)+1,reason:"no_fresh_fix"};
    s.attempts.set(minute,attempt);
    if(!tracker.geo?.getCurrentPosition){attempt.reason="gps_unavailable";return;}
    s.captureBusy=true;
    let done=false,timer=null;
    const finish=(position,error)=>{
      if(done)return;done=true;
      if(timer!==null){try{root.clearTimeout(timer);}catch(_){}}
      s.captureBusy=false;
      if(this.session!==s||tracker.phase!=="running"||tracker.phaseStarted!==phaseStarted){attempt.reason="capture_interrupted";return;}
      if(error){attempt.reason=error.code===1?"permission_denied":error.code===3?"gps_timeout":"gps_unavailable";return;}
      const c=position?.coords;
      if(!c||!Number.isFinite(c.accuracy)){attempt.reason="gps_unavailable";return;}
      if(c.accuracy>100){attempt.reason="low_accuracy";return;}
      // Use the existing validated tracker path. Both the watch and this
      // one-shot request may report a fix; timestamp/bucket guards dedupe.
      try{tracker.onPosition(position);this.observe(tracker);}
      catch(_){attempt.reason="no_fresh_fix";}
    };
    try{
      timer=root.setTimeout(()=>finish(null,{code:3}),15000);
      tracker.geo.getCurrentPosition(p=>finish(p,null),e=>finish(null,e),
        {enableHighAccuracy:true,maximumAge:0,timeout:12000});
    }catch(_){finish(null,{code:2});}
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
          result=await this.request(entry.endpoint||"live-route/events","POST",entry.body);
          if(entry.endpoint==="live-route/capture-status"){
            if(!Array.isArray(result?.savedMinutes)||!entry.body.minutes.every(m=>result.savedMinutes.includes(m.minuteIndex)))
              throw Error("GPS diagnostic confirmation incomplete.");
            this.acknowledge(entry);
            this.renderStatus();
            continue;
          }
          if(result?.locationSaved!==entry.body.saveLocation||
            !Array.isArray(result.recordedAlarmIds)||!Array.isArray(result.rejectedAlarmIds))
            throw Error("Unexpected GPS log response.");
          const acknowledged=new Set([...result.recordedAlarmIds,...result.rejectedAlarmIds]);
          if(entry.body.alarmIds.some(id=>!acknowledged.has(id)))throw Error("Alarm confirmation incomplete.");
        }catch(error){
          if(error.status===400){
            // A rejected request cannot be fixed by retrying; unblock later samples.
            this.acknowledge(entry);
            if(entry.body.saveLocation)this.missed++;
            if(entry.body.alarmIds)this.markLogs(entry,[],entry.body.alarmIds);
            this.error="A GPS event was rejected: "+error.message;
            continue;
          }
          this.retryAt=this.now()+RETRY_MS;
          this.error="Databricks upload pending: "+error.message;
          break;
        }
        this.acknowledge(entry);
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
  activeAlarmSession(){
    return this.tracker&&this.session?.id===this.tracker.id&&
      ["running","paused"].includes(this.tracker.phase)?this.session:null;
  }
  canManageAlarms(){
    const active=this.activeAlarmSession();
    return this.connected&&!this.busy&&!this.working&&!!this.config&&
      (!this.tracker||!!active&&active.routeKey===this.config.routeKey);
  }
  async refreshActiveAlarms(manual=false){
    const session=this.activeAlarmSession();
    if(!session||!this.connected||this.busy||this.working||this.refreshingAlarms)return;
    const revision=this.alarmRevision;
    this.refreshingAlarms=true;
    this.nextAlarmRefresh=this.now()+60000;
    if(manual)this.configMessage="Refreshing route alarms…";
    this.renderControls();
    const valid=()=>this.connected&&this.activeAlarmSession()===session&&
      !this.working&&this.alarmRevision===revision;
    try{
      const data=await this.request("live-route?route="+encodeURIComponent(session.route),"GET");
      if(valid()){
        const before=JSON.stringify(session.alarms);
        this.applyConfig(data);
        if(before!==JSON.stringify(session.alarms))this.renderDefinitions();
        this.renderLogs();
        this.configMessage="Alarms up to date.";
      }
    }catch(e){
      if(valid())this.configMessage="Alarm refresh failed: "+e.message+" · using last loaded alarms.";
    }finally{
      this.refreshingAlarms=false;
      this.nextAlarmRefresh=this.now()+60000;
      this.renderControls();
    }
  }

  async loadRoute(){
    if(this.activeAlarmSession()){await this.refreshActiveAlarms(true);return;}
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
    const active=this.activeAlarmSession();
    if(active&&data.routeKey!==active.routeKey)throw Error("The active route cannot be changed.");
    this.config=data;
    if(this.hasUI())$("route-name-input").value=data.routeName;
    if(active)active.alarms=data.alarms.map(a=>({...a}));
    // Never reset active.seen: already-triggered alarms stay deduplicated.
    this.configMessage="Route loaded: "+data.routeName+" · "+data.alarms.length+" enabled alarm(s).";
    for(const l of data.logs){
      const existing=this.logs.find(x=>x.tripId===l.tripId&&x.alarmId===l.alarmId);
      if(existing)existing.state="saved";
      else this.logs.push({...l,routeKey:data.routeKey,state:"saved"});
    }
    this.trimLogs();
  }
  renderSound(){
    if(!this.hasUI())return;
    const enabled=!!this.sound?.ready;
    text($("route-sound-toggle"),enabled?"Mute alarm sound":"Enable alarm sound");
    $("route-sound-toggle").disabled=!this.sound||!!this.sound.unlocking;
    $("route-sound-test").disabled=!this.sound||!!this.sound.unlocking;
    text($("route-sound-status"),this.sound?.enabled&&!enabled?"Audio is suspended. Enable sound again while safely parked.":(this.sound?.message||"Alarm sound unavailable on this device."));
    const alert=this.lastAlert;
    const visible=!!alert&&this.tracker?.id===alert.tripId;
    $("route-sound-event").hidden=!visible;
    if(visible){
      const names=alert.hits.map(h=>h.alarm.name+" ("+h.alarm.radiusKm+" km · "+h.distanceKm.toFixed(2)+" km away)");
      text($("route-sound-event"),"GPS alert: "+names.join(" · "));
    }
  }
  async toggleSound(){
    if(!this.sound)return;
    if(this.sound.ready)this.sound.mute();else await this.sound.enable();
    this.renderSound();
  }
  async testSound(){
    if(this.sound)await this.sound.test();
    this.renderSound();
  }
  readAlarmRow(){
    const name=$("route-alarm-name").value.trim(),lat=$("route-alarm-lat").value.trim(),lon=$("route-alarm-lon").value.trim();
    if(!lat||!lon)throw Error("Enter latitude and longitude.");
    const row={name,latitude:Number(lat),longitude:Number(lon),radius:$("route-alarm-radius").value};
    alarmRows([row]);
    return row;
  }
  clearAlarmForm(){
    for(const id of ["route-alarm-name","route-alarm-lat","route-alarm-lon"])$(id).value="";
  }
  queueAlarm(){
    if(!this.canManageAlarms())return;
    try{
      if(this.drafts.length&&this.draftRouteKey!==this.config.routeKey)throw Error("Queued locations belong to another route.");
      if(this.drafts.length>=20)throw Error("Save the current 20 locations before adding more.");
      const row=this.readAlarmRow();
      if(this.drafts.some(x=>JSON.stringify(x)===JSON.stringify(row)))throw Error("This location is already queued.");
      this.draftRouteKey=this.config.routeKey;this.draftRouteName=this.config.routeName;
      this.drafts.push(row);this.clearAlarmForm();
      this.configMessage="Location queued. Select Save queued alarms to activate it.";
    }catch(e){this.configMessage=e.message;}
    this.renderDrafts();this.renderControls();
  }
  clearDrafts(){
    if(this.working)return;
    this.drafts=[];this.draftRouteKey=null;this.draftRouteName="";
    this.renderDrafts();this.renderControls();
  }
  renderDrafts(){
    if(!this.hasUI())return;
    const list=$("route-alarm-drafts-list");list.replaceChildren();
    this.drafts.forEach((a,i)=>{
      const row=node("div",undefined,"route"),description=node("div");
      description.append(node("strong",a.name+" · "+(a.radius==="both"?"5 km and 1 km":a.radius+" km")),
        node("p",a.latitude.toFixed(6)+", "+a.longitude.toFixed(6)));
      const b=node("button","Remove","secondary");b.type="button";
      b.addEventListener("click",()=>{
        if(this.working)return;
        this.drafts.splice(i,1);
        if(!this.drafts.length){this.draftRouteKey=null;this.draftRouteName="";}
        this.renderDrafts();this.renderControls();
      });
      row.append(description,b);list.append(row);
    });
  }
  async saveBatch(rows,onSuccess){
    if(!this.canManageAlarms())return false;
    let entries;
    try{entries=alarmRows(rows);}catch(e){this.configMessage=e.message;this.renderControls();return false;}
    const route=this.config.routeName;
    this.alarmRevision++;this.working=true;this.configMessage="Saving "+entries.length+" alarm threshold(s)…";this.renderControls();
    try{
      const data=await this.request("route-alarms","POST",{route,alarms:entries});
      if(!Array.isArray(data?.savedAlarmIds)||data.savedAlarmIds.length!==entries.length)throw Error("Alarm confirmation incomplete. Refresh the route or retry.");
      this.applyConfig(data);
      onSuccess();
      this.configMessage=entries.length+" alarm threshold(s) saved and active for this route.";
      return true;
    }catch(e){this.configMessage="Alarm save failed: "+e.message;return false;}
    finally{this.working=false;this.renderDrafts();this.renderDefinitions();this.renderLogs();this.renderControls();}
  }
  async addAlarm(){
    if(!this.canManageAlarms())return;
    try{await this.saveBatch([this.readAlarmRow()],()=>this.clearAlarmForm());}
    catch(e){this.configMessage=e.message;this.renderControls();}
  }
  async saveQueuedAlarms(){
    if(!this.canManageAlarms()||!this.drafts.length||this.draftRouteKey!==this.config.routeKey)return;
    await this.saveBatch(this.drafts,()=>{
      this.drafts=[];this.draftRouteKey=null;this.draftRouteName="";
    });
  }
  async disableAlarm(id){
    if(!this.canManageAlarms())return;
    if(!root.confirm("Disable this alarm for the active and future trips? Existing saved alarm logs will be kept."))return;
    this.alarmRevision++;this.working=true;this.configMessage="Disabling alarm…";this.renderControls();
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
    const info=s?s.capturedMinutes.size+" GPS point(s) captured · "+s.savedLocations+" saved · "+s.missedMinutes+" missed minute(s) · "+s.loggedAlarms+" alarm(s) saved":"GPS points will be saved during an active trip.";
    const pending=this.queue.length?" · "+this.queue.length+" upload(s) pending":"";
    const missed=this.missed?" · "+this.missed+" point(s) not saved":"";
    text($("route-upload-status"),info+pending+missed+(this.error?" · "+this.error:"")+(this.queueStorageWarning?" · "+this.queueStorageWarning:""));
  }
}
const api={create:options=>new LiveRoutes(options),LiveRoutes,kmBetween,samplePoint,alarmMatches,alarmRows};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveLiveRoutes=api;
})(typeof window!=="undefined"?window:globalThis);
