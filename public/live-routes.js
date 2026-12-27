/* Foreground 1-minute GPS samples and route-triggered alarm logs.
   All acknowledged records are stored in Databricks; unsent events use a temporary device queue. */
(function(root){
"use strict";
const MAX_QUEUE=2000, MAX_MINUTE=14*24*60, RETRY_MS=15000;
const meters=km=>Math.round(km*1000).toLocaleString("en-IN")+" m";
const radiusLabel=km=>km>=1?km.toLocaleString("en-IN")+" km":meters(km);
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
    if(!name||name.length>200||!Number.isFinite(row.latitude)||Math.abs(row.latitude)>90||
       !Number.isFinite(row.longitude)||Math.abs(row.longitude)>180||!["100","200","500","1000","all","both"].includes(row.radius))
      throw Error("Select a valid location and trigger radius.");
    const radii=row.radius==="all"?[0.1,0.2,0.5,1]:row.radius==="both"?[0.5,0.2]:[Number(row.radius)/1000];
    for(const radiusKm of radii){
      const entry={name,latitude:row.latitude,longitude:row.longitude,radiusKm};
      entries.set(JSON.stringify(entry),entry);
    }
  }
  if(entries.size>40)throw Error("Submit a maximum of 40 alarm thresholds at a time.");
  return [...entries.values()];
}
const text=(el,s)=>{if(el.textContent!==s)el.textContent=s;};
function node(tag,content,className){
  const n=root.document.createElement(tag);if(content!==undefined)n.textContent=content;
  if(className)n.className=className;return n;
}
class LiveRoutes{
  constructor({request,now=()=>Date.now(),timer=true,sound=null,geo=root.navigator?.geolocation}){
    this.sound=sound||(root.DriveAlarmSound?new root.DriveAlarmSound.AlarmSound():null);
    this.lastAlert=null;this.lastTrackerPhase=null;
    this.places=[];this.selectedPlace=null;this.placeSearchVersion=0;this.searchingPlaces=false;this.placeStatus="";
    this.geo=geo;this.searchFix=null;this.gpsPending=null;this.gpsRetryAt=0;this.gpsMessage="";this.gpsEpoch=0;
    this.searchTimer=null;this.placeRequestTail=Promise.resolve();this.definitionDistances=new Map();this.resultDistances=[];
    this.request=request;this.now=now;this.connected=false;this.busy=false;this.working=false;
    this.config=null;this.session=null;this.tracker=null;this.queue=[];this.logs=[];this.sending=false;
    this.alarmRevision=0;this.refreshingAlarms=false;this.nextAlarmRefresh=0;
    this.retryAt=0;this.error="";this.missed=0;this.restoreQueue();this.configMessage="Load a named route to enable its GPS alarms.";
    if(root.document){
      $("route-name-input").addEventListener("input",()=>{
        this.config=null;this.resetPlaceSearch(true);this.configMessage=$("route-name-input").value.trim()?"Load this route before starting.":"Route name is mandatory.";
        this.renderDefinitions();this.renderLogs();this.renderControls();
      });
      $("route-load").addEventListener("click",()=>void this.loadRoute());
      $("route-place-query").addEventListener("input",()=>this.scheduleSearch());
      $("route-place-query").addEventListener("focus",()=>{
        if(this.canManageAlarms()&&!this.selectedPlace&&!this.places.length&&!this.searchingPlaces){
          if(!$("route-place-query").value.trim())void this.searchPlaces("nearby");
          else if($("route-place-query").value.trim().length>=3)this.scheduleSearch();
        }
      });
      $("route-place-query").addEventListener("keydown",e=>{if(e.key==="Enter"){e.preventDefault();void this.searchPlaces("search");}});
      $("route-place-search").addEventListener("click",()=>void this.searchPlaces("search"));
      $("route-nearby-search").addEventListener("click",()=>{$("route-place-query").value="";void this.searchPlaces("nearby");});
      $("route-add-alarm").addEventListener("click",()=>void this.addAlarm());
      this.renderSound();
      $("route-retry").addEventListener("click",()=>{this.retryAt=0;void this.flush();});
      root.addEventListener("beforeunload",e=>{if(this.queue.length){e.preventDefault();e.returnValue="";}});
    }
    if(timer)root.setInterval(()=>{void this.flush();this.renderDistances();},3000);
  }
  hasUI(){return !!root.document;}
  render(tracker,connected,busy){
    const wasConnected=this.connected,previousTracker=this.tracker;
    this.tracker=tracker;this.connected=!!connected;this.busy=!!busy;
    if(wasConnected&&!connected){
      this.gpsEpoch++;this.searchFix=null;this.gpsMessage="";this.resetPlaceSearch(true);
    }
    if(wasConnected&&!connected&&!tracker){
      this.config=null;this.resetPlaceSearch(true);this.logs=this.logs.filter(x=>x.state==="pending");
      this.configMessage="Reconnect and load the route.";
      this.renderDefinitions();this.renderLogs();
    }
    if(tracker&&this.session?.id===tracker.id){this.observe(tracker);this.captureTick(tracker);}
    if(previousTracker!==tracker)this.renderLogs();
    if(this.lastTrackerPhase==="running"&&tracker?.phase!=="running")this.sound?.stop();
    this.lastTrackerPhase=tracker?.phase||null;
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
    this.renderPlaceControls(canManage);this.renderDistances();
    for(const b of $("route-alarms-list").querySelectorAll("button"))b.disabled=!canManage;
    this.renderSound();
    $("route-retry").hidden=!this.queue.length;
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
      // Play locally before the database request. Audio playback failure never prevents GPS/DB logging.
      try{void Promise.resolve(this.sound?.notify(newAlerts)).finally(()=>this.renderSound()).catch(()=>{});}catch(_){}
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
    void this.getSearchLocation(false);
    this.resetPlaceSearch(true);this.working=true;this.config=null;this.configMessage="Loading route alarms from Databricks…";this.renderControls();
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
    if(this.config&&this.config.routeKey!==data.routeKey)this.resetPlaceSearch(true);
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
    // Routine sound/notification guidance is not shown. Preserve actual
    // audio or permission problems during tracking, and every named alarm.
    const active=["running","paused","stopping"].includes(this.tracker?.phase);
    const interrupted=this.tracker?.phase==="running"&&!this.sound?.ready&&!this.sound?.unlocking;
    const audioMessage=interrupted?"Alarm audio interrupted. GPS continues; check device audio when safely parked.":(this.sound?.message||"Alarm audio unavailable on this device.");
    const audioWarning=active&&(interrupted||/unavailable|could not|interrupted/i.test(audioMessage));
    const notificationMessage=this.sound?.notificationStatus?.()||"Device notifications unavailable. Named alerts appear here.";
    const notificationWarning=active&&/unavailable|blocked|could not be displayed/i.test(notificationMessage);
    $("route-sound-status").hidden=!audioWarning;
    text($("route-sound-status"),audioWarning?audioMessage:"");
    $("route-notification-status").hidden=!notificationWarning;
    text($("route-notification-status"),notificationWarning?notificationMessage:"");
    const alert=this.lastAlert;
    const visible=!!alert&&this.tracker?.id===alert.tripId;
    $("route-sound-event").hidden=!visible;
    $("route-alert-messages").hidden=!(audioWarning||notificationWarning||visible);
    if(visible){
      const names=alert.hits.map(h=>h.alarm.name+" ("+radiusLabel(h.alarm.radiusKm)+" · "+meters(h.distanceKm)+" away)");
      text($("route-sound-event"),"GPS alert: "+names.join(" · "));
    }
  }
  async ensureSound(){
    if(!this.sound){this.renderSound();return false;}
    const pending=this.sound.enable();
    this.sound.enableNotifications?.();
    this.renderSound();
    const ready=await pending;
    this.renderSound();
    return ready;
  }
  validGps(p,maxAge){
    const now=this.now();
    return p&&[p.latitude,p.longitude,p.accuracyM,p.t].every(Number.isFinite)&&
      Math.abs(p.latitude)<=90&&Math.abs(p.longitude)<=180&&p.accuracyM>=0&&p.accuracyM<=100&&
      p.t<=now+5000&&now-p.t<=maxAge;
  }
  currentGps(){
    const live=this.tracker?.live;
    const candidate=live?{latitude:live.lat,longitude:live.lon,accuracyM:live.accuracy,t:live.t}:null;
    const fresh=this.tracker?.phase==="running"?15000:45000;
    return [candidate,this.searchFix].filter(p=>this.validGps(p,fresh)).sort((a,b)=>b.t-a.t)[0]||null;
  }
  async getSearchLocation(force=false){
    const existing=this.currentGps();if(existing)return existing;
    if(this.gpsPending)return this.gpsPending;
    if(!this.geo?.getCurrentPosition){this.gpsMessage="Current GPS unavailable; place search still works.";return null;}
    if(!force&&this.now()<this.gpsRetryAt)return null;
    const connection=this.connected,epoch=this.gpsEpoch;
    this.gpsMessage="Getting current location…";this.renderDistances();
    this.gpsPending=new Promise(resolve=>{
      let done=false,timer;
      const finish=(position,error)=>{
        if(done)return;done=true;if(timer!==undefined)root.clearTimeout(timer);
        const c=position?.coords,p=c?{latitude:c.latitude,longitude:c.longitude,accuracyM:c.accuracy,t:position.timestamp}:null;
        // Never persist this one-shot search position or add it to trip GPS logs.
        if(connection&&this.connected&&epoch===this.gpsEpoch&&this.validGps(p,45000)){
          this.searchFix=p;this.gpsMessage="Suggestions prioritise your current location.";resolve(p);
        }else if(epoch===this.gpsEpoch){
          this.gpsRetryAt=this.now()+60000;
          this.gpsMessage=error?.code===1?"Location permission denied; type a place or city.":"Current GPS unavailable; type a place or city.";
          resolve(null);
        }else resolve(null);
        this.renderDistances();
      };
      timer=root.setTimeout(()=>finish(null,{code:3}),5500);
      try{this.geo.getCurrentPosition(p=>finish(p,null),e=>finish(null,e),{enableHighAccuracy:true,maximumAge:15000,timeout:5000});}
      catch(_){finish(null,{code:2});}
    }).finally(()=>{this.gpsPending=null;});
    return this.gpsPending;
  }
  distanceText(target,point=this.currentGps()){
    if(!point)return "Waiting for current GPS";
    const d=kmBetween(point,target);
    return Number.isFinite(d)?meters(d)+" away · straight-line":"Distance unavailable";
  }
  renderDistances(){
    if(!this.hasUI())return;
    const position=this.currentGps(),label=$("route-location-bias");
    const message=position?"Suggestions prioritise your current location.":this.gpsMessage;
    label.hidden=!message;text(label,message);
    if(this.selectedPlace)text($("route-place-distance"),this.distanceText(this.selectedPlace,position));
    for(const {place,label} of this.resultDistances)text(label,position?meters(kmBetween(position,place))+" away":"");
    for(const {alarm,label} of this.definitionDistances.values()){
      const already=this.activeAlarmSession()?.alerted?.has(alarm.id);
      text(label,this.distanceText(alarm,position)+(already?" · Triggered this trip":""));
    }
  }
  resetPlaceSearch(clearQuery=false){
    if(this.searchTimer!==null){root.clearTimeout(this.searchTimer);this.searchTimer=null;}
    this.placeSearchVersion++;this.places=[];this.selectedPlace=null;this.searchingPlaces=false;this.placeStatus="";this.resultDistances=[];
    if(this.hasUI()){
      if(clearQuery)$("route-place-query").value="";
      $("route-place-results").replaceChildren();
    }
  }
  scheduleSearch(){
    this.resetPlaceSearch(false);this.renderControls();
    const query=$("route-place-query").value.trim();
    if(!this.canManageAlarms()||query.length<3)return;
    const version=this.placeSearchVersion;
    this.searchTimer=root.setTimeout(()=>{
      this.searchTimer=null;
      if(this.placeSearchVersion===version)void this.searchPlaces("autocomplete");
    },650);
  }
  renderPlaceControls(canManage){
    if(!this.hasUI())return;
    $("route-place-query").disabled=!canManage;
    $("route-place-search").disabled=!canManage||this.searchingPlaces||$("route-place-query").value.trim().length<2;
    $("route-nearby-search").disabled=!canManage||this.searchingPlaces;
    text($("route-place-search"),this.searchingPlaces?"Searching…":"Search location");
    $("route-place-results-wrap").hidden=!this.places.length||!!this.selectedPlace;
    for(const button of $("route-place-results").querySelectorAll("button"))button.disabled=!canManage||this.searchingPlaces;
    $("route-alarm-radius").disabled=!canManage;
    const chosen=this.selectedPlace;
    $("route-add-alarm").disabled=!canManage||!chosen||this.searchingPlaces;
    $("route-place-status").hidden=!this.placeStatus;text($("route-place-status"),this.placeStatus);
    $("route-place-confirmation").hidden=!chosen;
    if(chosen){
      text($("route-place-selected"),chosen.name);
      $("route-place-map").href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(chosen.latitude+","+chosen.longitude);
    }else $("route-place-map").removeAttribute("href");
  }
  async searchPlaces(mode="search"){
    if(!this.canManageAlarms())return;
    const query=$("route-place-query").value.trim();
    if(mode!=="nearby"&&query.length<2)return;
    this.resetPlaceSearch(false);
    const version=this.placeSearchVersion,key=this.config?.routeKey;
    const current=()=>this.placeSearchVersion===version&&this.config?.routeKey===key&&this.connected&&$("route-place-query").value.trim()===query;
    this.searchingPlaces=true;this.placeStatus=mode==="nearby"?"Finding nearby places…":"Searching for matching locations…";this.renderControls();
    try{
      const gps=await this.getSearchLocation(mode!=="autocomplete");
      await this.placeRequestTail.catch(()=>{});
      if(!current())return;
      if(mode==="nearby"&&!gps){
        this.placeStatus="Allow location access to see nearby places, or type a place name.";return;
      }
      const body={query,mode};
      if(gps)body.location={latitude:gps.latitude,longitude:gps.longitude};
      const pending=Promise.resolve(this.request("places/search","POST",body));
      this.placeRequestTail=pending.catch(()=>{});
      const data=await pending;
      if(!current())return;
      if(!Array.isArray(data?.results))throw Error("Unexpected search response. Refresh the app after deployment.");
      this.places=data.results.slice(0,8).filter(p=>p&&typeof p.name==="string"&&p.name.trim()&&p.name.length<=200&&Number.isFinite(p.latitude)&&Math.abs(p.latitude)<=90&&Number.isFinite(p.longitude)&&Math.abs(p.longitude)<=180);
      const list=$("route-place-results");
      for(const [i,place] of this.places.entries()){
        const button=node("button",undefined,"secondary"),name=node("strong",place.name),distance=node("span","","hint");
        button.type="button";button.style.textAlign="left";button.style.whiteSpace="normal";
        button.append(name,node("br"),distance);button.addEventListener("click",()=>this.choosePlace(String(i)));
        list.append(button);this.resultDistances.push({place,label:distance});
      }
      this.placeStatus=typeof data.message==="string"&&data.message?data.message:(this.places.length?"":"No matching locations. Try another name, city or nearby landmark.");
    }catch(e){if(current())this.placeStatus="Location search failed: "+e.message;}
    finally{
      if(this.placeSearchVersion===version){this.searchingPlaces=false;this.renderControls();}
    }
  }
  choosePlace(value){
    if(!this.canManageAlarms()||this.searchingPlaces)return;
    const i=/^\d+$/.test(value)?Number(value):-1;
    this.selectedPlace=this.places[i]||null;
    this.placeStatus="";this.renderControls();
  }
  readAlarmRow(){
    const place=this.selectedPlace;
    if(!place)throw Error("Search for a place and select the correct location first.");
    const row={name:place.name,latitude:place.latitude,longitude:place.longitude,radius:$("route-alarm-radius").value};
    alarmRows([row]);
    return row;
  }
  clearAlarmForm(){
    this.resetPlaceSearch(true);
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
    finally{this.working=false;this.renderDefinitions();this.renderLogs();this.renderControls();}
  }
  async addAlarm(){
    if(!this.canManageAlarms())return;
    try{const saved=await this.saveBatch([this.readAlarmRow()],()=>this.clearAlarmForm());if(!saved){this.placeStatus=this.configMessage;this.renderControls();}}
    catch(e){this.placeStatus=e.message;this.renderControls();}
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
    const list=$("route-alarms-list");list.replaceChildren();this.definitionDistances.clear();
    const alarms=this.config?.alarms||[];
    if(!alarms.length){list.append(node("p","No enabled alarms for this route.","hint"));return;}
    for(const a of alarms){
      const row=node("div",undefined,"route"),description=node("div");
      const map=node("a","View location in Google Maps","text-btn");
      map.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(a.latitude+","+a.longitude);
      map.target="_blank";map.rel="noopener noreferrer";
      const location=node("p");location.append(map);
      const distance=node("p","","hint");
      const legacy=a.radiusKm>1?" (existing alarm)":"";
      description.append(node("strong",a.name+" · "+radiusLabel(a.radiusKm)+legacy),distance,location);
      this.definitionDistances.set(a.id,{alarm:a,label:distance});
      const button=node("button","Disable","secondary");button.type="button";
      button.addEventListener("click",()=>void this.disableAlarm(a.id));
      row.append(description,button);list.append(row);
    }
    this.renderDistances();
  }
  renderLogs(){
    if(!this.hasUI())return;
    const key=this.tracker&&this.session?this.session.routeKey:this.config?.routeKey;
    const list=$("route-alarm-logs");list.replaceChildren();
    const logs=this.logs.filter(x=>x.routeKey===key).slice(0,30);
    if(!logs.length){list.append(node("p","No alarm logs for this route yet.","hint"));text($("route-alarm-notice"),"");$("route-alarm-notice").hidden=true;return;}
    for(const l of logs){
      const row=node("div",undefined,"route"),description=node("div");
      description.append(node("strong",l.name+" · "+radiusLabel(l.radiusKm)+" alarm"),
        node("p",meters(l.distanceKm)+" away · "+new Date(l.capturedAtMs).toLocaleString()));
      row.append(description,node("span",l.state==="saved"?"Saved":l.state==="pending"?"Pending":"Not saved"));
      list.append(row);
    }
    const latest=logs.find(x=>x.tripId===this.session?.id);
    const banner=$("route-alarm-notice");
    banner.hidden=!latest;
    if(latest)text(banner,"GPS alarm: "+latest.name+" — "+meters(latest.distanceKm)+" away ("+(latest.state==="saved"?"saved to Databricks":latest.state==="pending"?"saving…":"not saved")+")");
  }
  renderStatus(){
    if(!this.hasUI())return;
    const s=this.tracker&&this.session?.id===this.tracker.id?this.session:null;
    const parts=[];
    if(s)parts.push(s.capturedMinutes.size+" GPS point(s) captured · "+s.savedLocations+" saved · "+s.missedMinutes+" missed minute(s) · "+s.loggedAlarms+" alarm(s) saved");
    if(this.queue.length)parts.push(this.queue.length+" upload(s) pending");
    if(this.missed)parts.push(this.missed+" point(s) not saved");
    if(this.error)parts.push(this.error);
    if(this.queueStorageWarning)parts.push(this.queueStorageWarning);
    $("route-upload-status").hidden=!parts.length;
    text($("route-upload-status"),parts.join(" · "));
  }
}
const api={create:options=>new LiveRoutes(options),LiveRoutes,kmBetween,samplePoint,alarmMatches,alarmRows,meters};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveLiveRoutes=api;
})(typeof window!=="undefined"?window:globalThis);
