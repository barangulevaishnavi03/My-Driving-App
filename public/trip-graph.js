/* Foreground speed samples and manually marked breaker events. No synthetic GPS/speed. */
(function(root){
"use strict";
const PREFIX="myDriving.graphPending.v1.", NAME_PREFIX="myDriving.breakerName.v1.", SAMPLE_MS=5000, WINDOW_MS=14*86400000,
  FLUSH_MS=60000, MAX_PENDING=5000, MAX_SPEED_PENDING=4500;
const finite=n=>typeof n==="number"&&Number.isFinite(n);
const hasCoordinates=e=>finite(e?.latitude)&&finite(e?.longitude)&&Math.abs(e.latitude)<=90&&Math.abs(e.longitude)<=180;
const $=id=>root.document?.getElementById(id);
const text=(el,value)=>{if(el&&el.textContent!==value)el.textContent=value;};
function node(tag,value){const el=root.document.createElement(tag);if(value!==undefined)el.textContent=value;return el;}
function validSpeed(n){return finite(n)&&n>=0&&n<=250;}
function currentFix(tracker,now){
  const p=tracker?.live,start=+tracker?.start,segment=Math.max(start,tracker?.phaseStarted||start);
  if(tracker?.phase!=="running"||!tracker.start||!p||
    ![p.lat,p.lon,p.accuracy,p.t,segment,start].every(finite)||
    Math.abs(p.lat)>90||Math.abs(p.lon)>180||p.accuracy<0||p.accuracy>100||
    p.t<segment||p.t>now||now-p.t>15000)return null;
  const reading=tracker.speedReading?.(now);
  // Speed and coordinates belong to the same actual fix; an old estimated
  // speed must not be attached to a later location.
  const speed=p.accuracy<=50&&now-p.t<=12000&&tracker.liveSpeed?.t===p.t&&validSpeed(reading?.value)?reading.value:null;
  return {latitude:p.lat,longitude:p.lon,accuracyM:p.accuracy,fixAtMs:Math.trunc(p.t),speedKmh:speed};
}
function createSpeedEvent(tracker,now){
  const fix=currentFix(tracker,now),start=+tracker?.start;
  if(!fix||fix.speedKmh===null||fix.fixAtMs-start>=WINDOW_MS)return null;
  return {id:"s"+Math.floor((fix.fixAtMs-start)/SAMPLE_MS),type:"speed",atMs:fix.fixAtMs,
    segmentStartedAtMs:Math.max(start,tracker.phaseStarted||start),level:null,...fix,cadenceMs:SAMPLE_MS};
}
function createBreakerEvent(tracker,level,now,makeId){
  if(tracker?.phase!=="running"||!tracker.start||![1,2,3].includes(level)||
    now<+tracker.start||now-(+tracker.start)>=WINDOW_MS)return null;
  const fix=currentFix(tracker,now)||{latitude:null,longitude:null,accuracyM:null,fixAtMs:null,speedKmh:null};
  return {id:"b-"+makeId(),type:"breaker",atMs:now,
    segmentStartedAtMs:Math.max(+tracker.start,tracker.phaseStarted||+tracker.start),level,...fix,cadenceMs:null};
}
function isEvent(e){
  return e&&typeof e.id==="string"&&["speed","breaker"].includes(e.type)&&finite(e.atMs)&&
    (e.type==="speed"?validSpeed(e.speedKmh):[1,2,3].includes(e.level));
}
function elapsedLabel(ms,seconds=false){
  const s=Math.max(0,Math.floor(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s/60)%60;
  return seconds?[h,m,s%60].map(n=>String(n).padStart(2,"0")).join(":"):
    (h?String(h)+":"+String(m).padStart(2,"0"):Math.floor(s/60)+"m");
}
function chartData(events,start,end){
  const sorted=events.filter(isEvent).sort((a,b)=>a.atMs-b.atMs||a.id.localeCompare(b.id));
  const speeds=sorted.filter(e=>e.type==="speed"),breakers=sorted.filter(e=>e.type==="breaker");
  const first=sorted[0]?.atMs,last=sorted[sorted.length-1]?.atMs;
  const startMs=finite(start)?Math.min(start,first??start):(first??0);
  const endMs=Math.max(startMs+1000,finite(end)?end:0,last??0);
  const maxSpeed=sorted.reduce((m,e)=>validSpeed(e.speedKmh)?Math.max(m,e.speedKmh):m,0);
  const segments=[];let current=[],prev=null;
  for(const e of speeds){
    const gap=prev&&e.atMs-prev.atMs>Math.max(15000,1.5*Math.max(e.cadenceMs||SAMPLE_MS,prev.cadenceMs||SAMPLE_MS));
    const phaseChange=prev&&prev.segmentStartedAtMs!==e.segmentStartedAtMs;
    if(gap||phaseChange){if(current.length)segments.push(current);current=[];}
    current.push(e);prev=e;
  }
  if(current.length)segments.push(current);
  return {speeds,breakers,segments,startMs,endMs,maxSpeed};
}
const LEVEL_COLORS=["","#d3a012","#e17626","#c94343"];
const LEVEL_TINTS=["","#fffae7","#fff1e7","#fceaea"];
const ZOOM_MINUTES=new Set(["5","30","60"]);
function graphWindow(data,mode="full",offsetMs=0){
  const duration=Math.max(1000,data.endMs-data.startMs);
  const spanMs=ZOOM_MINUTES.has(mode)?Math.min(duration,Number(mode)*60000):duration;
  const maxOffsetMs=Math.max(0,duration-spanMs);
  const offset=Math.max(0,Math.min(maxOffsetMs,finite(offsetMs)?offsetMs:0));
  return {startMs:data.startMs+offset,endMs:data.startMs+offset+spanMs,spanMs,maxOffsetMs,offsetMs:offset};
}
function inWindow(event,range){return event.atMs>=range.startMs&&event.atMs<=range.endMs;}
function markersInRange(data,range){return data.breakers.filter(b=>inWindow(b,range));}
function clockElapsed(ms,seconds=false){
  const s=Math.max(0,Math.floor(ms/1000)),h=Math.floor(s/3600),m=Math.floor(s/60)%60;
  return [h,m,...(seconds?[s%60]:[])].map(n=>String(n).padStart(2,"0")).join(":");
}
function drawChart(canvas,data,range=graphWindow(data),selectedId=""){
  if(!canvas)return null;
  const width=Math.max(230,canvas.clientWidth||600),height=420,dpr=Math.min(2,root.devicePixelRatio||1);
  const w=Math.round(width*dpr),h=Math.round(height*dpr);
  if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h;
  const c=canvas.getContext?.("2d");if(!c)return null;
  c.setTransform(dpr,0,0,dpr,0,0);c.clearRect(0,0,width,height);
  const left=67,right=width-14,top=26,bottom=239,laneTop=273,laneHeight=30,laneBottom=laneTop+3*laneHeight;
  const max=Math.max(20,Math.ceil(data.maxSpeed/20)*20);
  const x=t=>left+(right-left)*(t-range.startMs)/range.spanMs;
  const y=v=>bottom-(bottom-top)*v/max;
  const laneY=level=>laneTop+(3-level+.5)*laneHeight;
  c.font="12px system-ui, sans-serif";c.lineWidth=1;c.fillStyle="#586c76";
  c.textAlign="left";c.fillText("Speed (km/h)",left,16);
  for(let i=0;i<=4;i++){
    const k=max*i/4,yy=y(k);
    c.strokeStyle="#dce6e8";c.beginPath();c.moveTo(left,yy);c.lineTo(right,yy);c.stroke();
    c.textAlign="right";c.fillText(String(Math.round(k)),left-9,yy+4);
  }
  c.textAlign="left";c.fillText("Breaker level",left,laneTop-9);
  // Severity is encoded by both a fixed, labeled lane and its colour.
  for(const level of [3,2,1]){
    c.fillStyle=LEVEL_TINTS[level];c.fillRect(left,laneY(level)-laneHeight/2,right-left,laneHeight-1);
    c.fillStyle="#263a44";c.textAlign="right";c.fillText("Level "+level,left-8,laneY(level)+4);
    c.strokeStyle="#dce6e8";c.beginPath();c.moveTo(left,laneY(level)+laneHeight/2);c.lineTo(right,laneY(level)+laneHeight/2);c.stroke();
  }
  const ticks=width<420?2:width<700?4:6;
  for(let i=0;i<=ticks;i++){
    const t=range.startMs+range.spanMs*i/ticks,xx=x(t);
    c.strokeStyle="#e2e9eb";c.beginPath();c.moveTo(xx,top);c.lineTo(xx,bottom);c.moveTo(xx,laneTop);c.lineTo(xx,laneBottom);c.stroke();
    c.fillStyle="#586c76";c.textAlign=i===0?"left":i===ticks?"right":"center";
    c.fillText(clockElapsed(t-data.startMs,range.spanMs<3600000),xx,385);
  }
  c.textAlign="center";c.fillText("Elapsed journey time", (left+right)/2,408);
  // Preserve the exact original speed segments. Clip the trace to the zoom
  // window, never connecting across pauses or missing GPS intervals.
  c.save();c.beginPath();c.rect(left,top,right-left,bottom-top);c.clip();
  c.strokeStyle="#0b8580";c.lineWidth=1.8;c.lineJoin="round";c.lineCap="round";
  for(const segment of data.segments){
    if(segment[segment.length-1].atMs<range.startMs||segment[0].atMs>range.endMs)continue;
    // Include at most one actual observation just outside either boundary.
    let first=segment.findIndex(e=>e.atMs>=range.startMs);
    if(first<0)continue;
    first=Math.max(0,first-1);
    let last=segment.findIndex((e,i)=>i>=first&&e.atMs>range.endMs);
    if(last<0)last=segment.length-1;
    const points=segment.slice(first,last+1);
    c.beginPath();points.forEach((e,i)=>i?c.lineTo(x(e.atMs),y(e.speedKmh)):c.moveTo(x(e.atMs),y(e.speedKmh)));
    c.stroke();
    if(points.length===1){const p=points[0];c.fillStyle="#0b8580";c.beginPath();c.arc(x(p.atMs),y(p.speedKmh),2.7,0,Math.PI*2);c.fill();}
  }
  c.restore();
  const visibleBreakers=markersInRange(data,range);
  const markerWidth=range.spanMs<=3600000?7:Math.max(4,Math.min(6,(right-left)/140));
  const markers=visibleBreakers.map(event=>({event,x:x(event.atMs),y:laneY(event.level)}));
  const selected=markers.find(m=>m.event.id===selectedId);
  if(selected){
    c.strokeStyle="#536776";c.lineWidth=1.2;c.setLineDash([4,4]);c.beginPath();
    c.moveTo(selected.x,top);c.lineTo(selected.x,bottom);c.moveTo(selected.x,laneTop);c.lineTo(selected.x,laneBottom);c.stroke();c.setLineDash([]);
  }
  for(const m of markers){
    const xx=Math.max(left,Math.min(right-markerWidth,m.x-markerWidth/2));
    c.fillStyle=LEVEL_COLORS[m.event.level];c.fillRect(xx,m.y-10,markerWidth,20);
  }
  if(selected){
    const xx=Math.max(left,Math.min(right-markerWidth,selected.x-markerWidth/2));
    c.strokeStyle="#263a44";c.lineWidth=1.5;c.strokeRect(Math.max(left,xx-2),selected.y-12,Math.min(markerWidth+4,right-Math.max(left,xx-2)),24);
  }
  if(!data.speeds.some(e=>inWindow(e,range))){
    c.fillStyle="#677a84";c.textAlign="center";c.font="12px system-ui, sans-serif";
    c.fillText(width<340?"No speed readings":"No speed readings in this range",(left+right)/2,(top+bottom)/2);
  }
  return {width,height,left,right,laneTop,laneHeight,laneBottom,markers};
}
function breakerAt(geometry,px,py){
  if(!geometry||!finite(px)||!finite(py)||px<geometry.left-10||px>geometry.right+10||py<geometry.laneTop||py>geometry.laneBottom)return null;
  // Restrict the selection to the row tapped, not neighbouring levels.
  const level=3-Math.min(2,Math.floor((py-geometry.laneTop)/geometry.laneHeight));
  let nearest=null,dist=19;
  for(const m of geometry.markers){
    if(m.event.level!==level)continue;
    const d=Math.abs(m.x-px);
    if(d<dist){nearest=m.event;dist=d;}
  }
  return nearest;
}
class TripGraph{
  constructor({request,now=()=>Date.now(),timer=true,storage,makeId=()=>root.crypto?.randomUUID?.()||(Date.now()+"-"+Math.random().toString(36).slice(2))}){
    this.request=request;this.now=now;try{this.storage=storage??root.localStorage;}catch(_){this.storage=null;}this.makeId=makeId;
    this.pending=new Map();this.stores=new Map();this.connected=false;this.busy=false;this.active=null;this.tracker=null;
    this.sending=false;this.retryAt=0;this.error="";this.storageWarning="";this.selectedId="";this.trips=[];this.visible=false;
    this.optionSig="";this.listSig="";this.lastMark=null;this.lastSampleId="";this.lastPhase=null;
    this.zoomMode="full";this.zoomOffsetMs=0;this.zoomTripId="";this.selectedBreakerId="";
    this.fullChart=null;this.chartRange=null;this.chartGeometry=null;
    this.nameJobs=new Map();this.nameSending=false;this.nameRetryAt=0;this.nameError="";this.nameStorageWarning="";
    this.restore();this.restoreNames();
    if(root.document){
      $("breaker-here").addEventListener("click",()=>this.toggleMenu());
      for(const level of [1,2,3])$("breaker-level-"+level).addEventListener("click",()=>this.mark(level));
      $("graph-trip-select").addEventListener("change",()=>{this.selectedId=$("graph-trip-select").value;this.listSig="";this.show();void this.load(this.selectedId);});
      $("graph-refresh").addEventListener("click",()=>{this.retryAt=0;void this.flush(true);void this.load(this.selectedId,true);});
      $("graph-upload-retry").addEventListener("click",()=>{this.retryAt=0;this.nameRetryAt=0;void this.flush(true);void this.resolveNames();});
      $("graph-resolve-names")?.addEventListener("click",()=>this.resolveMissing());
      $("graph-time-range")?.addEventListener("change",()=>this.changeZoom($("graph-time-range").value));
      $("graph-range-start")?.addEventListener("input",()=>{this.zoomOffsetMs=Number($("graph-range-start").value)*1000;this.renderGraph();});
      $("graph-range-prev")?.addEventListener("click",()=>this.moveZoom(-1));
      $("graph-range-next")?.addEventListener("click",()=>this.moveZoom(1));
      $("graph-canvas")?.addEventListener("click",e=>this.selectOnChart(e));
      root.addEventListener?.("resize",()=>{if(this.visible)this.renderGraph();});
      root.addEventListener?.("beforeunload",e=>{if(this.pending.size){e.preventDefault();e.returnValue="";}});
    }
    if(timer)root.setInterval(()=>{void this.flush(false);void this.resolveNames();},3000);
  }
  restore(){
    try{
      if(!this.storage)throw Error("No device storage");
      for(let i=0;i<this.storage.length;i++){
        const key=this.storage.key(i);if(!key?.startsWith(PREFIX))continue;
        try{
          const entry=JSON.parse(this.storage.getItem(key));
          if(typeof entry?.tripId==="string"&&typeof entry.route==="string"&&finite(entry.startedAtMs)&&isEvent(entry.event)){
            entry.key=key;this.pending.set(key,entry);
          }
        }catch(_){this.storageWarning="Some queued graph events could not be restored.";}
      }
    }catch(_){this.storageWarning="Device storage unavailable; unsent graph data may be lost on closure.";}
  }
  restoreNames(){
    try{
      for(let i=0;i<(this.storage?.length||0);i++){
        const key=this.storage.key(i);if(!key?.startsWith(NAME_PREFIX))continue;
        try{
          const job=JSON.parse(this.storage.getItem(key));
          if(typeof job?.tripId==="string"&&typeof job?.eventId==="string"&&key===NAME_PREFIX+job.tripId+"."+job.eventId)this.nameJobs.set(key,job);
        }catch(_){this.nameStorageWarning="Some queued location lookups could not be restored.";}
      }
    }catch(_){this.nameStorageWarning="Location lookup retry storage unavailable.";}
  }
  enqueueName(tripId,event){
    if(event.type!=="breaker"||event.locationName||!hasCoordinates(event))return false;
    const key=NAME_PREFIX+tripId+"."+event.id;
    if(this.nameJobs.has(key))return false;
    if(this.nameJobs.size>=5000){this.nameStorageWarning="Location lookup queue full; resolve missing names from Graphical Analysis later.";return false;}
    const job={tripId,eventId:event.id};
    this.nameJobs.set(key,job);
    try{if(!this.storage)throw Error("No storage");this.storage.setItem(key,JSON.stringify(job));}
    catch(_){this.nameStorageWarning="Some location lookups are memory-only; missing names can be resolved later.";}
    return true;
  }
  async resolveNames(){
    if(this.nameSending||!this.connected||!this.nameJobs.size||this.now()<this.nameRetryAt)return;
    this.nameSending=true;
    try{
      // One lookup per invocation, separate from the speed/graph upload queue.
      const [key,job]=this.nameJobs.entries().next().value;
      const data=await this.request("trip-graph/breaker-location","POST",job);
      if(data?.tripId!==job.tripId||data.eventId!==job.eventId||!["resolved","not_found","no_gps"].includes(data.status)||
        (data.status==="resolved"&&!(typeof data.locationName==="string"&&data.locationName.trim())))throw Error("Unexpected location lookup response.");
      const e=this.stores.get(job.tripId)?.events.get(job.eventId);
      if(e&&data.status==="resolved")e.locationName=data.locationName;
      try{this.storage?.removeItem(key);}catch(_){this.nameStorageWarning="A completed location lookup could not be removed locally; retry is safe.";}
      this.nameJobs.delete(key);this.nameError="";
    }catch(e){this.nameError="Location lookup pending: "+e.message;this.nameRetryAt=this.now()+60000;}
    finally{this.nameSending=false;this.renderStatus();if(this.visible)this.renderGraph();}
  }
  resolveMissing(){
    const s=this.stores.get(this.selectedId);if(!s||!this.connected)return;
    let queued=0;
    for(const e of s.events.values()){
      if(this.pending.has(PREFIX+this.selectedId+"."+e.id))continue;
      if(this.enqueueName(this.selectedId,e)&&++queued>=50)break;
    }
    this.nameRetryAt=0;this.renderStatus();this.renderGraph();void this.resolveNames();
  }
  storeFor(id){
    if(!id)return null;
    if(!this.stores.has(id)){
      const s={events:new Map(),loading:false,loaded:false,error:"",limited:false};
      for(const entry of this.pending.values())if(entry.tripId===id)s.events.set(entry.event.id,entry.event);
      this.stores.set(id,s);
      if(this.stores.size>5){
        for(const [key,old] of this.stores){
          if(this.stores.size<=5)break;
          if(key!==id&&key!==this.active?.tripId&&key!==this.selectedId&&!old.loading)this.stores.delete(key);
        }
      }
    }
    return this.stores.get(id);
  }
  enqueue(event,meta){
    if(!meta||!event)return false;
    const key=PREFIX+meta.tripId+"."+event.id,store=this.storeFor(meta.tripId);
    if(store.events.has(event.id)||this.pending.has(key))return true;
    if(this.pending.size>=(event.type==="speed"?MAX_SPEED_PENDING:MAX_PENDING)){
      this.error="Graph upload queue is full. Reconnect and retry; new graph readings may be missing.";return false;
    }
    const entry={key,tripId:meta.tripId,route:meta.route,startedAtMs:meta.startedAtMs,event,queuedAt:this.now()};
    try{if(!this.storage)throw Error("No storage");this.storage.setItem(key,JSON.stringify(entry));}
    catch(_){this.storageWarning="Device storage full or unavailable; some graph events are memory-only.";}
    this.pending.set(key,entry);store.events.set(event.id,event);
    return true;
  }
  async flush(force=false){
    if(this.sending||!this.connected||!this.pending.size||this.now()<this.retryAt)return;
    const queued=[...this.pending.values()];
    if(!force&&queued.length<100&&!queued.some(e=>e.event.type==="breaker"||this.now()-e.queuedAt>=FLUSH_MS))return;
    this.sending=true;this.renderStatus();
    try{
      while(this.connected&&this.pending.size){
        const all=[...this.pending.values()],first=all.find(e=>e.event.type==="breaker")||all[0];
        const batch=all.filter(e=>e.tripId===first.tripId).slice(0,100);
        const data=await this.request("trip-graph/events","POST",{tripId:first.tripId,route:first.route,startedAtMs:first.startedAtMs,events:batch.map(e=>e.event)});
        if(!Array.isArray(data?.savedIds)||!batch.every(e=>data.savedIds.includes(e.event.id)))throw Error("Graph save confirmation incomplete.");
        for(const e of batch){
          this.enqueueName(e.tripId,e.event);
          try{this.storage?.removeItem(e.key);}catch(_){this.storageWarning="A saved graph event could not be removed locally; retries are safe.";}
          this.pending.delete(e.key);
        }
        this.error="";
      }
    }catch(e){this.error="Graph upload pending: "+e.message;this.retryAt=this.now()+30000;}
    finally{this.sending=false;this.renderStatus();if(this.visible)this.renderGraph();void this.resolveNames();}
  }
  toggleMenu(){
    if(!$("breaker-here")||$("breaker-here").disabled)return;
    const menu=$("breaker-options"),open=menu.hidden;menu.hidden=!open;$("breaker-here").setAttribute("aria-expanded",String(open));
  }
  closeMenu(){if($("breaker-options")){$("breaker-options").hidden=true;$("breaker-here").setAttribute("aria-expanded","false");}}
  mark(level){
    if(this.busy||!this.active)return false;
    const event=createBreakerEvent(this.tracker,level,this.now(),this.makeId);
    if(!event)return false;
    this.closeMenu();
    if(!this.enqueue(event,this.active)){this.renderStatus();return false;}
    this.lastMark={id:event.id,tripId:this.active.tripId,level,hasFix:event.fixAtMs!==null};
    this.renderStatus();if(this.visible)this.renderGraph();
    void this.flush(true);return true;
  }
  update(tracker,route,connected,busy,trips,visible){
    const wasConnected=this.connected,previous=this.active?.tripId,phase=this.lastPhase;
    this.connected=!!connected;this.busy=!!busy;this.tracker=tracker;this.visible=!!visible;this.trips=trips||[];
    this.active=tracker?.start&&route?{tripId:tracker.id,route,startedAtMs:+tracker.start,endedAtMs:tracker.end?+tracker.end:null}:null;
    if(this.active&&this.active.tripId!==previous){
      this.lastSampleId="";this.lastMark=null;this.selectedId=this.active.tripId;
      this.storeFor(this.active.tripId);this.listSig="";
    }
    if(this.active&&tracker.phase==="running"){
      const event=createSpeedEvent(tracker,this.now());
      if(event&&event.id!==this.lastSampleId){
        if(this.enqueue(event,this.active))this.lastSampleId=event.id;
      }
    }
    this.lastPhase=tracker?.phase||null;
    if(this.connected&&!wasConnected){this.retryAt=0;this.nameRetryAt=0;void this.flush(true);void this.resolveNames();}
    if(phase==="running"&&this.lastPhase!=="running"||previous&&!this.active)void this.flush(true);
    this.renderControls();this.renderStatus();
    if(this.visible){this.syncOptions();this.renderGraph();const s=this.storeFor(this.selectedId);if(this.connected&&s&&!s.loaded&&!s.loading&&!s.error)void this.load(this.selectedId);}
  }
  renderControls(){
    if(!$("breaker-here"))return;
    const enabled=!!this.active&&this.tracker?.phase==="running"&&!this.busy;
    $("breaker-here").disabled=!enabled;
    for(const n of [1,2,3])$("breaker-level-"+n).disabled=!enabled;
    if(!enabled)this.closeMenu();
  }
  renderStatus(){
    if(!$("breaker-status"))return;
    const mark=this.lastMark, pending=this.pending.size, active=mark&&this.active?.tripId===mark.tripId;
    let msg=active?"Breaker Level "+mark.level+" marked · "+(this.pending.has(PREFIX+mark.tripId+"."+mark.id)?"pending Databricks save":"saved to Databricks")+(mark.hasFix?"":" · GPS position unavailable"):"";
    if(active&&mark.hasFix&&!this.pending.has(PREFIX+mark.tripId+"."+mark.id)){
      const e=this.stores.get(mark.tripId)?.events.get(mark.id);
      msg+=" · "+(e?.locationName||(this.nameJobs.has(NAME_PREFIX+mark.tripId+"."+mark.id)?"resolving location name":"Location name unavailable"));
    }
    if(this.error||this.storageWarning||this.nameError||this.nameStorageWarning)msg=[msg,this.error,this.storageWarning,this.nameError,this.nameStorageWarning].filter(Boolean).join(" · ");
    text($("breaker-status"),msg);$("breaker-status").hidden=!msg;
    $("graph-upload-retry").hidden=(!pending||(!this.error&&!this.storageWarning))&&(!this.nameJobs.size||!this.nameError);
    $("graph-upload-retry").disabled=!this.connected||this.sending||this.nameSending;
    const status=[$("graph-status")&&pending?pending+" graph event(s) pending":"",this.error,this.storageWarning,this.nameJobs.size?this.nameJobs.size+" location name(s) pending":"",this.nameError,this.nameStorageWarning].filter(Boolean).join(" · ");
    text($("graph-status"),status);if($("graph-status"))$("graph-status").hidden=!status;
  }
  options(){
    const list=[],live=this.active;
    if(live)list.push({id:live.tripId,label:"Current trip · "+live.route,startedAtMs:live.startedAtMs,endedAtMs:live.endedAtMs});
    for(const t of [...this.trips].filter(t=>!t.sample&&t.id!==live?.tripId).sort((a,b)=>(b.date+" "+b.time).localeCompare(a.date+" "+a.time))){
      list.push({id:t.id,label:(t.date||"")+" "+(t.time||"")+" · "+(t.routeName||t.origin+" → "+t.destination),
        startedAtMs:Date.parse(t.tracking?.startedAt||""),endedAtMs:Date.parse(t.tracking?.endedAt||"")});
    }return list;
  }
  syncOptions(){
    const options=this.options(),sel=$("graph-trip-select");if(!sel)return options;
    const sig=JSON.stringify(options.map(o=>[o.id,o.label]));
    if(!options.some(o=>o.id===this.selectedId))this.selectedId=options[0]?.id||"";
    if(sig!==this.optionSig){
      this.optionSig=sig;sel.replaceChildren();
      if(!options.length){const option=node("option","No recorded trips");option.value="";sel.append(option);}
      for(const o of options){const option=node("option",o.label);option.value=o.id;sel.append(option);}
    }
    sel.value=this.selectedId;sel.disabled=!options.length;
    $("graph-refresh").disabled=!this.connected||!this.selectedId;
    return options;
  }
  show(){
    if(!this.visible)return;
    this.syncOptions();this.renderGraph();
    const s=this.storeFor(this.selectedId);if(this.connected&&s&&!s.loaded&&!s.loading)void this.load(this.selectedId);
  }
  setVisible(visible){this.visible=visible;if(visible)this.show();}
  async load(id,force=false){
    if(!this.connected||!id)return;
    const s=this.storeFor(id);if(s.loading||s.loaded&&!force)return;
    s.loading=true;s.error="";this.renderGraph();
    try{
      const data=await this.request("trip-graph?tripId="+encodeURIComponent(id),"GET");
      if(data?.tripId!==id||!Array.isArray(data.events))throw Error("Unexpected graph response.");
      for(const e of data.events){
        if(isEvent(e)){const old=s.events.get(e.id);if(!e.locationName&&old?.locationName)e.locationName=old.locationName;s.events.set(e.id,e);}
      }
      s.loaded=true;s.limited=!!data.breakerLimitReached;
    }catch(e){s.error="Could not load graph: "+e.message;}
    finally{s.loading=false;if(this.visible&&this.selectedId===id)this.renderGraph();}
  }
  changeZoom(mode){
    if(mode!=="full"&&!ZOOM_MINUTES.has(mode))return;
    const old=this.zoomMode;this.zoomMode=mode;
    if(this.fullChart&&mode!=="full"){
      const {startMs,endMs}=this.fullChart,selected=this.fullChart.breakers.find(b=>b.id===this.selectedBreakerId);
      if(selected)this.zoomOffsetMs=selected.atMs-startMs-Number(mode)*30000;
      else if(old==="full")this.zoomOffsetMs=this.active?.tripId===this.selectedId?endMs-startMs-Number(mode)*60000:0;
    }
    if(mode==="full")this.zoomOffsetMs=0;
    this.renderGraph();
  }
  moveZoom(direction){
    if(!this.chartRange||this.zoomMode==="full")return;
    this.zoomOffsetMs+=direction*this.chartRange.spanMs;this.renderGraph();
  }
  syncZoom(data){
    if(this.zoomTripId!==this.selectedId){
      this.zoomTripId=this.selectedId;this.zoomMode="full";this.zoomOffsetMs=0;this.selectedBreakerId="";
    }
    const mode=$("graph-time-range"),controls=$("graph-range-controls"),slider=$("graph-range-start");
    const range=graphWindow(data,this.zoomMode,this.zoomOffsetMs);
    this.zoomOffsetMs=range.offsetMs;
    if(mode){
      mode.value=this.zoomMode;mode.disabled=!this.selectedId;
    }
    if(controls)controls.hidden=this.zoomMode==="full"||!this.selectedId;
    if(slider){
      slider.max=String(Math.ceil(range.maxOffsetMs/1000));
      slider.value=String(Math.ceil(range.offsetMs/1000));
      slider.disabled=range.maxOffsetMs===0;
      slider.setAttribute("aria-valuetext",clockElapsed(range.startMs-data.startMs,true));
    }
    if($("graph-range-prev"))$("graph-range-prev").disabled=range.offsetMs<=0;
    if($("graph-range-next"))$("graph-range-next").disabled=range.offsetMs>=range.maxOffsetMs;
    text($("graph-range-label"),clockElapsed(range.startMs-data.startMs,true)+" to "+clockElapsed(range.endMs-data.startMs,true)+" elapsed");
    return range;
  }
  selectOnChart(e){
    const canvas=$("graph-canvas"),g=this.chartGeometry;
    if(!g||!canvas?.getBoundingClientRect)return;
    const rect=canvas.getBoundingClientRect();if(!rect.width||!rect.height)return;
    const b=breakerAt(g,(e.clientX-rect.left)/rect.width*g.width,(e.clientY-rect.top)/rect.height*g.height);
    if(b)this.selectBreaker(b.id);
  }
  selectBreaker(id,scroll=false){
    const b=this.fullChart?.breakers.find(b=>b.id===id);
    if(!b)return;
    this.selectedBreakerId=id;
    if(this.chartRange&&this.zoomMode!=="full"&&!inWindow(b,this.chartRange))this.zoomOffsetMs=b.atMs-this.fullChart.startMs-this.chartRange.spanMs/2;
    this.renderGraph();
    if(scroll)$("graph-canvas")?.scrollIntoView?.({block:"center",behavior:"smooth"});
  }
  renderSelected(data,range){
    const box=$("graph-selected-breaker");if(!box)return;
    const b=data.breakers.find(e=>e.id===this.selectedBreakerId&&inWindow(e,range));
    box.hidden=!b;
    if(!b)return;
    const pending=this.pending.has(PREFIX+this.selectedId+"."+b.id);
    const naming=pending||this.nameJobs.has(NAME_PREFIX+this.selectedId+"."+b.id);
    text($("graph-selected-title"),"Level "+b.level+" · "+(pending?"Pending save":"Saved"));
    text($("graph-selected-info"),new Date(b.atMs).toLocaleString()+" · "+clockElapsed(b.atMs-data.startMs,true)+" elapsed · "+(validSpeed(b.speedKmh)?Math.round(b.speedKmh)+" km/h":"Speed unavailable"));
    text($("graph-selected-location"),b.locationName||(hasCoordinates(b)?(naming?"Location name pending":"Location name unavailable"):"GPS location unavailable"));
    const link=$("graph-selected-map");
    if(link){link.hidden=!hasCoordinates(b);if(!link.hidden)link.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(b.latitude+","+b.longitude);else link.removeAttribute?.("href");}
  }
  renderGraph(){
    if(!this.visible||!$("graph-canvas"))return;
    const meta=this.options().find(o=>o.id===this.selectedId),s=this.storeFor(this.selectedId);
    const events=s?[...s.events.values()]:[];
    // Old minute data is retained only when no dense samples cover it;
    // avoid overlaying two representations of the same speed reading.
    const dense=events.filter(e=>e.type==="speed"&&!e.id.startsWith("minute-"));
    const fineTimes=new Set(dense.map(e=>Math.floor(e.atMs/60000)));
    const filtered=events.filter(e=>!e.id.startsWith("minute-")||!fineTimes.has(Math.floor(e.atMs/60000)));
    const end=meta?.id===this.active?.tripId&&!finite(meta?.endedAtMs)?this.now():meta?.endedAtMs;
    const data=chartData(filtered,meta?.startedAtMs,end);
    this.fullChart=data;
    const range=this.syncZoom(data);this.chartRange=range;
    const visibleBreakers=markersInRange(data,range);
    if(this.selectedBreakerId&&!visibleBreakers.some(b=>b.id===this.selectedBreakerId))this.selectedBreakerId="";
    this.chartGeometry=drawChart($("graph-canvas"),data,range,this.selectedBreakerId);
    this.renderSelected(data,range);
    const live=meta?.id===this.active?.tripId&&this.tracker?.phase==="running";
    const reading=live?this.tracker.speedReading?.(this.now())?.value:null;
    const msgs=[s?.loading?"Loading saved data…":s?.error||"",s?.limited?"Some older breaker marks are not shown (table limit).":"",
      live?"Live speed: "+(validSpeed(reading)?Math.round(reading)+" km/h":"—"):"",data.speeds.length+" speed reading(s)",data.breakers.length+" breaker mark(s)",
      data.speeds.some(e=>e.id.startsWith("minute-"))?"Older trip: existing one-minute speed samples.":""].filter(Boolean);
    text($("graph-summary"),meta?msgs.join(" · "):"Start a trip or select a saved trip.");
    const missing=data.breakers.some(b=>hasCoordinates(b)&&!b.locationName&&!this.pending.has(PREFIX+this.selectedId+"."+b.id)&&!this.nameJobs.has(NAME_PREFIX+this.selectedId+"."+b.id));
    if($("graph-resolve-names"))$("graph-resolve-names").disabled=!this.connected||!missing;
    const listSummary=$("graph-list-summary");
    if(listSummary){listSummary.hidden=this.zoomMode==="full";text(listSummary,visibleBreakers.length+" of "+data.breakers.length+" breaker marks in this time range");}
    const signature=JSON.stringify([this.selectedId,this.zoomMode,this.selectedBreakerId,visibleBreakers.map(b=>[b.id,b.locationName||null,this.pending.has(PREFIX+this.selectedId+"."+b.id),this.nameJobs.has(NAME_PREFIX+this.selectedId+"."+b.id)])]);
    if(signature!==this.listSig){
      this.listSig=signature;const list=$("graph-breaker-list");list.replaceChildren();
      if(!visibleBreakers.length){list.append(node("p",this.zoomMode==="full"?"No breaker marks for this trip.":"No breaker marks in this time range."));return;}
      for(const b of [...visibleBreakers].reverse()){
        const row=node("div");row.className="route";
        const desc=node("div");
        const heading=node("strong","Level "+b.level);heading.style.borderLeft="5px solid "+LEVEL_COLORS[b.level];heading.style.paddingLeft="7px";
        desc.append(heading,node("p",new Date(b.atMs).toLocaleString()+" · "+elapsedLabel(b.atMs-data.startMs,true)+" elapsed · "+(validSpeed(b.speedKmh)?Math.round(b.speedKmh)+" km/h":"Speed unavailable")));
        if(hasCoordinates(b)){
          const naming=this.nameJobs.has(NAME_PREFIX+this.selectedId+"."+b.id)||this.pending.has(PREFIX+this.selectedId+"."+b.id);
          desc.append(node("p",b.locationName||(naming?"Location name pending":"Location name unavailable")));
          const link=node("a","View breaker location");link.href="https://www.google.com/maps/search/?api=1&query="+encodeURIComponent(b.latitude+","+b.longitude);
          link.target="_blank";link.rel="noopener noreferrer";desc.append(link);
        }else desc.append(node("p","GPS location unavailable"));
        const pending=this.pending.has(PREFIX+this.selectedId+"."+b.id);
        const actions=node("div");actions.className="button-row";
        const button=node("button",b.id===this.selectedBreakerId?"Selected":"Show on graph");button.type="button";button.className="secondary";
        button.setAttribute("aria-pressed",String(b.id===this.selectedBreakerId));
        button.addEventListener("click",()=>this.selectBreaker(b.id,true));
        actions.append(node("span",pending?"Pending":"Saved"),button);
        row.append(desc,actions);list.append(row);
      }
    }
  }
}
const api={TripGraph,createSpeedEvent,createBreakerEvent,chartData,drawChart,currentFix,elapsedLabel,graphWindow,markersInRange,breakerAt,clockElapsed};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveTripGraph=api;
})(typeof window!=="undefined"?window:globalThis);
