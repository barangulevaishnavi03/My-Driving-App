/* Foreground-only trip tracker. Route points stay in this browser tab.
   Only endpoints and aggregate tracking statistics are included in a saved trip. */
(function(root){
"use strict";
const GAP_MS=30000, FRESH_MS=15000, GOOD_ACCURACY=50, START_WINDOW=20000,
      MAX_TRACE_POINTS=2500, MAX_SPEED_KMH=250,
      SPEED_FRESH_MS=12000, SPEED_PAIR_MIN_MS=2000, SPEED_PAIR_MAX_MS=15000,
      SPEED_ESTIMATE_ACCURACY=25;
const rad=n=>n*Math.PI/180;
function kmBetween(a,b){
  const dLat=rad(b.lat-a.lat),dLon=rad(b.lon-a.lon);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLon/2)**2;
  return 6371.0088*2*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
}
function readPosition(position, now){
  const c=position?.coords,t=Number(position?.timestamp);
  if(!c||![c.latitude,c.longitude,c.accuracy,t].every(Number.isFinite)||
    Math.abs(c.latitude)>90||Math.abs(c.longitude)>180||c.accuracy<0||c.accuracy>20000000||
    now-t>FRESH_MS||t-now>5000)return null;
  // GeolocationCoordinates.speed is metres per second, and may be null.
  const nativeKmh=typeof c.speed==="number"&&Number.isFinite(c.speed)&&c.speed>=0
    ?c.speed*3.6:null;
  return {lat:c.latitude,lon:c.longitude,accuracy:c.accuracy,t,
    nativeKmh:nativeKmh!==null&&nativeKmh<=MAX_SPEED_KMH?nativeKmh:null};
}
function endpoint(p,prefix){
  if(!p)return {};
  return {[prefix+"Latitude"]:p.lat,[prefix+"Longitude"]:p.lon,
    [prefix+"Accuracy"]:p.accuracy,[prefix+"CapturedAt"]:new Date(p.t).toISOString()};
}
function formatDuration(ms){
  const seconds=Math.max(0,Math.floor(ms/1000));
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,"0")).join(":");
}
class TripTracker{
  constructor({id,geo,now=()=>Date.now(),onChange=()=>{},lookupPin=async()=>"",setTimer=(fn,ms)=>root.setTimeout(fn,ms),clearTimer=timer=>root.clearTimeout(timer)}){
    this.id=id;this.geo=geo;this.now=now;this.onChange=onChange;this.lookupPin=lookupPin;this.setTimer=(fn,ms)=>setTimer(fn,ms);this.clearTimer=timer=>clearTimer(timer);
    this.phase="ready";this.start=null;this.end=null;this.pauseAt=null;this.breaks=[];this.watchId=null;
    this.run=0;this.anchor=null;this.lastGoodAt=null;this.live=null;this.startPoint=null;this.endPoint=null;
    this.startPin="";this.endPin="";this.distanceKm=0;this.fixes=0;this.gaps=0;this.trace=[];this.traceCount=0;
    this.speedAnchor=null;this.liveSpeed=null;this.speedDetail="Waiting for GPS";
    this.message="Ready to start.";this.disposed=false;this.endTimer=null;this.startDeadline=null;this.phaseStarted=0;
  }
  changed(){if(!this.disposed)this.onChange(this);}
  async pinFor(point,which){
    try{
      const p=await this.lookupPin(point.lat,point.lon);
      if(!this.disposed&&typeof p==="string"&&/^[1-9][0-9]{5}$/.test(p)){
        this[which+"Pin"]=p;this.changed();
      }
    }catch(_){/* PIN remains manually editable. */}
  }
  begin(){
    if(this.phase!=="ready"||this.disposed)return;
    this.start=new Date(this.now());this.phase="running";this.phaseStarted=+this.start;
    this.startDeadline=+this.start+START_WINDOW;
    this.message="Acquiring departure GPS. Stay parked until captured or unavailable.";
    this.changed();this.watch();
  }
  watch(){
    if(this.disposed||this.phase!=="running")return;
    if(!this.geo?.watchPosition){this.message="GPS unavailable. Timing continues; enter distance manually.";this.changed();return;}
    const generation=++this.run;
    const active=()=>!this.disposed&&this.phase==="running"&&generation===this.run;
    try{
      const watchId=this.geo.watchPosition(p=>{if(active())this.onPosition(p);},err=>{
        if(!active())return;
        this.message=err?.code===1?"Location permission denied. Timing continues; GPS distance is incomplete.":"Waiting for GPS. Distance may be incomplete.";
        if(this.lastGoodAt!==null)this.markGap();
        if(err?.code===1)this.clearWatch();
        this.changed();
      },{enableHighAccuracy:true,maximumAge:0,timeout:20000});
      if(active())this.watchId=watchId;
      else this.geo.clearWatch(watchId);
    }catch(_){this.message="GPS unavailable. Timing continues; enter distance manually.";this.changed();}
  }
  clearWatch(){
    this.resetSpeed();
    this.run++;
    if(this.watchId!==null){try{this.geo?.clearWatch(this.watchId);}catch(_){}this.watchId=null;}
  }
  resetSpeed(){
    this.speedAnchor=null;
    this.liveSpeed=null;
    this.speedDetail="Waiting for GPS";
  }
  newSegment(){this.anchor=null;this.lastGoodAt=null;this.resetSpeed();}
  updateSpeed(p){
    // Native speed is preferred. Never turn null, bad or stale GPS into 0 km/h.
    if(p.accuracy>GOOD_ACCURACY){
      this.resetSpeed();this.speedDetail="Low GPS accuracy";return;
    }
    if(p.nativeKmh!==null){
      this.liveSpeed={kmh:p.nativeKmh,t:p.t,source:"Device GPS"};
      this.speedDetail="Device GPS";
      this.speedAnchor=p.accuracy<=SPEED_ESTIMATE_ACCURACY?p:null;
      return;
    }
    // Fallback: estimate speed only from sufficiently accurate, fresh fix pairs.
    // Uncertain movement is left unavailable rather than reported as stationary.
    if(p.accuracy>SPEED_ESTIMATE_ACCURACY){
      this.resetSpeed();this.speedDetail="Need more accurate GPS";return;
    }
    const previous=this.speedAnchor;
    if(!previous||p.t-previous.t>SPEED_PAIR_MAX_MS||p.t<=previous.t){
      this.speedAnchor=p;this.liveSpeed=null;
      this.speedDetail="Waiting for another GPS fix";return;
    }
    const dt=p.t-previous.t;
    if(dt<SPEED_PAIR_MIN_MS){
      // Keep a still-fresh estimate between fast fixes, without renewing
      // its timestamp. Never reuse an older native-speed reading as a new fix.
      if(this.liveSpeed?.source!=="Estimated from GPS movement"){
        this.liveSpeed=null;this.speedDetail="Waiting for another GPS fix";
      }
      return;
    }
    const km=kmBetween(previous,p);
    this.speedAnchor=p;
    if(km*1000<=Math.max(5,previous.accuracy+p.accuracy)){
      this.liveSpeed=null;this.speedDetail="Movement below GPS accuracy";return;
    }
    const kmh=km*3600000/dt;
    if(!Number.isFinite(kmh)||kmh>MAX_SPEED_KMH){
      this.liveSpeed=null;this.speedDetail="Unreliable GPS movement";return;
    }
    this.liveSpeed={kmh,t:p.t,source:"Estimated from GPS movement"};
    this.speedDetail=this.liveSpeed.source;
  }
  speedReading(now=this.now()){
    if(this.phase==="paused")return {value:null,detail:"Tracking paused"};
    if(this.phase==="stopping"||this.phase==="finished")return {value:null,detail:"Trip stopped"};
    if(this.phase!=="running"||this.disposed)return {value:null,detail:"Start trip to track speed"};
    if(this.liveSpeed&&now-this.liveSpeed.t<=SPEED_FRESH_MS&&now-this.liveSpeed.t>=-5000){
      return {value:this.liveSpeed.kmh,detail:this.liveSpeed.source};
    }
    if(this.live&&now-this.live.t>SPEED_FRESH_MS)return {value:null,detail:"GPS speed unavailable or stale"};
    return {value:null,detail:this.speedDetail};
  }
  markGap(){
    if(this.anchor||this.lastGoodAt!==null)this.gaps++;
    this.newSegment();
  }
  pushTrace(p,newSegment){
    if(newSegment||!this.trace.length)this.trace.push([]);
    this.trace[this.trace.length-1].push(p);
    this.traceCount++;
    while(this.traceCount>MAX_TRACE_POINTS){
      this.trace[0].shift();this.traceCount--;
      if(!this.trace[0].length)this.trace.shift();
    }
  }
  acceptDistance(p){
    if(p.accuracy>GOOD_ACCURACY)return;
    if(this.lastGoodAt!==null&&p.t<=this.lastGoodAt)return;
    if(this.lastGoodAt!==null&&p.t-this.lastGoodAt>GAP_MS)this.markGap();
    this.lastGoodAt=p.t;this.fixes++;
    if(!this.anchor){this.anchor=p;this.pushTrace(p,true);return;}
    const dt=(p.t-this.anchor.t)/1000;
    if(dt<=0)return;
    const km=kmBetween(this.anchor,p);
    const threshold=Math.max(0.008,Math.min(0.035,(p.accuracy+this.anchor.accuracy)/2000));
    if(km<threshold)return;
    if(km/(dt/3600)>MAX_SPEED_KMH){
      this.gaps++;this.anchor=p;this.pushTrace(p,true);return;
    }
    this.distanceKm+=km;this.anchor=p;this.pushTrace(p,false);
  }
  onPosition(position){
    const now=this.now(),p=readPosition(position,now);
    if(!p||p.t<this.phaseStarted-2000)return;
    if(this.live&&p.t<=this.live.t)return;
    this.live=p;
    if(!this.startPoint&&this.phaseStarted===+this.start&&p.t<=this.startDeadline&&now<=this.startDeadline&&p.accuracy<=100){
      this.startPoint=p;void this.pinFor(p,"start");
    }
    this.acceptDistance(p);
    this.updateSpeed(p);
    this.message=p.accuracy>GOOD_ACCURACY?
      "Low GPS accuracy; this fix is not counted toward distance.":
      this.startPoint?"Departure GPS captured. Live location updating.":
      "Departure GPS was not captured in time; live tracking is running.";
    this.changed();
  }
  pause(){
    if(this.phase!=="running"||this.disposed||this.breaks.length>=1000)return;
    this.pauseAt=this.now();this.phase="paused";this.clearWatch();this.newSegment();
    this.message="Trip paused. Location updates and distance recording stopped.";this.changed();
  }
  resume(){
    if(this.phase!=="paused"||this.disposed)return;
    const at=this.now();
    this.breaks.push({from:this.pauseAt,to:Math.max(this.pauseAt,at)});this.pauseAt=null;
    this.phaseStarted=at;this.phase="running";this.newSegment();this.message="Resuming GPS; stay parked until a fix arrives.";
    this.changed();this.watch();
  }
  snapshot(now=this.now()){
    const end=this.end?+this.end:now,elapsed=this.start?Math.max(0,end-+this.start):0;
    let breaks=this.breaks.reduce((sum,b)=>sum+Math.max(0,b.to-b.from),0);
    if(this.pauseAt!==null)breaks+=Math.max(0,end-this.pauseAt);
    breaks=Math.min(elapsed,breaks);
    return {elapsedMs:elapsed,breakMs:breaks,activeMs:elapsed-breaks,breakCount:this.breaks.length+(this.pauseAt!==null?1:0)};
  }
  // Stop always freezes timing immediately and releases the trip-entry form.
  // Browser timers must be called through their Window receiver, not as tracker methods.
  // GPS and PIN lookup are optional, time-bounded operations, never a save prerequisite.
  async stop(){
    if(this.disposed||!["running","paused"].includes(this.phase))return;
    const wasRunning=this.phase==="running";
    this.end=new Date(this.now());
    if(this.pauseAt!==null){this.breaks.push({from:this.pauseAt,to:Math.max(this.pauseAt,+this.end)});this.pauseAt=null;}
    this.phase="stopping";
    this.clearWatch();
    this.message="Capturing arrival GPS (up to 8 seconds)… remain parked.";
    try{
      this.changed();
      const point=await new Promise(resolve=>{
        let done=false;
        const finish=p=>{
          if(done)return;
          done=true;
          const timer=this.endTimer;
          this.endTimer=null;
          this.cancelEnd=null;
          // Cleanup must never prevent the promise from resolving.
          if(timer!==null){try{this.clearTimer(timer);}catch(_){}}
          resolve(p);
        };
        this.cancelEnd=()=>finish(null);
        if(!this.geo?.getCurrentPosition){finish(null);return;}
        try{
          // Permission prompts, unavailable GPS or browser errors must not block entry.
          this.endTimer=this.setTimer(()=>finish(null),8000);
          this.geo.getCurrentPosition(position=>{
            try{
              const p=readPosition(position,this.now());
              finish(p&&p.t>=+this.end-2000?p:null);
            }catch(_){finish(null);}
          },()=>finish(null),{enableHighAccuracy:true,timeout:7500,maximumAge:0});
        }catch(_){finish(null);}
      });
      if(this.disposed)return;
      if(point){
        this.endPoint=point;this.live=point;
        if(wasRunning)this.acceptDistance(point);
        this.message="Arrival GPS captured. Looking up PIN briefly…";
        this.changed();
        let timer=null;
        try{
          await Promise.race([
            this.pinFor(point,"end"),
            new Promise(resolve=>{timer=this.setTimer(resolve,2000);})
          ]);
        }catch(_){/* A missing PIN never prevents saving. */}
        finally{if(timer!==null){try{this.clearTimer(timer);}catch(_){}}}
      }
    }catch(error){
      // Unexpected API or timer errors must still leave a usable, stopped trip.
      console.warn("Optional arrival capture did not finish:",error?.name||"error");
    }finally{
      if(!this.disposed){
        this.phase="finished";
        this.message=this.endPoint
          ?"Arrival GPS captured. Review the endpoint and PIN before saving."
          :"Arrival GPS unavailable. Enter destination PIN and distance manually if needed.";
        try{this.changed();}catch(error){console.warn("Trip completion display update failed:",error?.name||"error");}
      }
    }
  }
  restore(cp){
    if(this.phase!=="ready"||cp.tripId!==this.id)throw Error("Invalid trip recovery.");
    this.start=new Date(cp.startedAt);this.end=cp.endedAt?new Date(cp.endedAt):null;
    this.pauseAt=cp.pauseAt?Date.parse(cp.pauseAt):null;
    this.breaks=cp.breaks.map(b=>({from:Date.parse(b.from),to:Date.parse(b.to)}));
    this.distanceKm=cp.distanceKm;this.fixes=cp.fixes;this.gaps=cp.gaps+(cp.phase==="running"?1:0);
    this.startPoint=cp.startPoint;this.endPoint=cp.endPoint;
    this.startPin=cp.startPin;this.endPin=cp.endPin;
    this.phase=cp.phase;this.phaseStarted=this.now();this.startDeadline=+this.start+START_WINDOW;
    // Do not bridge the gap between the last stored fix and the next new fix.
    this.live=cp.phase==="running"?null:cp.lastPoint;this.newSegment();
    this.message=cp.phase==="finished"?"Recovered stopped trip. Complete its details.":
      cp.phase==="paused"?"Recovered paused trip. Resume when ready.":"Recovered trip. GPS distance excludes the time the app was closed.";
  }
  metadata(){
    if(!this.start||!this.end)return null;
    return {startedAt:this.start.toISOString(),endedAt:this.end.toISOString(),
      startOffsetMinutes:this.start.getTimezoneOffset(),endOffsetMinutes:this.end.getTimezoneOffset(),
      breaks:this.breaks.filter(b=>b.to>=b.from).map(b=>({from:new Date(b.from).toISOString(),to:new Date(b.to).toISOString()})),
      estimatedDistanceKm:Math.round(this.distanceKm*1000)/1000,gpsFixCount:this.fixes,gpsGapCount:this.gaps};
  }
  discard(){
    this.disposed=true;this.clearWatch();if(this.cancelEnd)this.cancelEnd();
  }
}
// The existing dashboard calls drawTrace on every render (including its
// one-second clock refresh). Mount the speed card beside Average Speed once,
// and refresh it through that hook without replacing the user's HTML/app.js.
function renderLiveSpeed(tracker){
  const doc=root.document;
  if(!doc)return;
  let value=doc.getElementById("live-speed-value");
  let detail=doc.getElementById("live-speed-detail");
  if(!value||!detail){
    const average=doc.getElementById("live-average")?.closest(".metric");
    if(!average||doc.getElementById("live-speed-card"))return;
    const card=doc.createElement("div");
    card.className="metric";card.id="live-speed-card";
    const label=doc.createElement("div");
    label.className="label";label.textContent="LIVE SPEED";
    value=doc.createElement("div");
    value.className="value";value.id="live-speed-value";
    detail=doc.createElement("div");
    detail.className="detail";detail.id="live-speed-detail";
    card.append(label,value,detail);
    average.insertAdjacentElement("afterend",card);
  }
  const reading=tracker?.speedReading()||{value:null,detail:"Start trip to track speed"};
  const speed=reading.value===null?"—":Math.round(reading.value)+" km/h";
  if(value.textContent!==speed)value.textContent=speed;
  if(detail.textContent!==reading.detail)detail.textContent=reading.detail;
}
function drawTrace(canvas,tracker){
  renderLiveSpeed(tracker);
  if(!canvas)return;const c=canvas.getContext("2d");if(!c)return;
  const w=canvas.width,h=canvas.height;c.clearRect(0,0,w,h);c.fillStyle="#eef4f5";c.fillRect(0,0,w,h);
  c.strokeStyle="#d9e4e6";c.lineWidth=1;
  for(let x=0;x<w;x+=40){c.beginPath();c.moveTo(x,0);c.lineTo(x,h);c.stroke();}
  for(let y=0;y<h;y+=40){c.beginPath();c.moveTo(0,y);c.lineTo(w,y);c.stroke();}
  const pts=tracker?.trace.flat()||[],live=tracker?.live;
  const all=live?[...pts,live]:pts;
  if(!all.length){c.fillStyle="#536c76";c.font="15px system-ui";c.textAlign="center";c.fillText("Waiting for location",w/2,h/2);return;}
  const origin=all[0],cos=Math.max(.01,Math.cos(rad(origin.lat)));
  const project=p=>({x:((p.lon-origin.lon+540)%360-180)*111320*cos,y:(p.lat-origin.lat)*111320});
  const coords=all.map(project);
  const minX=Math.min(...coords.map(p=>p.x)),maxX=Math.max(...coords.map(p=>p.x));
  const minY=Math.min(...coords.map(p=>p.y)),maxY=Math.max(...coords.map(p=>p.y));
  const cx=(minX+maxX)/2,cy=(minY+maxY)/2;
  const scale=Math.min((w-64)/Math.max(80,maxX-minX),(h-64)/Math.max(80,maxY-minY));
  const screen=p=>{const q=project(p);return {x:w/2+(q.x-cx)*scale,y:h/2-(q.y-cy)*scale};};
  c.strokeStyle="#087e79";c.lineWidth=4;c.lineCap="round";c.lineJoin="round";
  for(const segment of tracker.trace){if(segment.length<2)continue;c.beginPath();segment.forEach((p,i)=>{const q=screen(p);i?c.lineTo(q.x,q.y):c.moveTo(q.x,q.y);});c.stroke();}
  const dot=(p,color)=>{const q=screen(p);c.beginPath();c.arc(q.x,q.y,7,0,Math.PI*2);c.fillStyle=color;c.fill();c.strokeStyle="#fff";c.lineWidth=2;c.stroke();};
  if(pts.length)dot(pts[0],"#087e79");if(live)dot(live,"#2563eb");
  c.fillStyle="#536c76";c.font="12px system-ui";c.textAlign="left";c.fillText("N ↑",12,18);
}
const api={TripTracker,kmBetween,endpoint,formatDuration,drawTrace,renderLiveSpeed};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveTripTracker=api;
})(typeof window!=="undefined"?window:globalThis);
