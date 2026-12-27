/* Foreground recovery, with temporary device checkpoint + acknowledged Databricks state.
   Device identifier is not an authentication credential. No app token is persisted. */
(function(root){
"use strict";
const DEVICE="myDriving.deviceId.v1", KEY="myDriving.activeTrip.v1", LEASE="myDriving.recoveryLease.v1";
const unique=()=>root.crypto?.randomUUID?.()||"device-"+Date.now()+"-"+Math.random().toString(36).slice(2);
const iso=ms=>new Date(ms).toISOString();
const active=cp=>!!cp&&cp.phase!=="retired";
const point=p=>p?{lat:p.lat,lon:p.lon,accuracy:p.accuracy,t:p.t,nativeKmh:null}:null;
function snapshot(tracker,route,device,version,now){
  return {deviceId:device,tripId:tracker.id,version,route,startedAt:tracker.start.toISOString(),
    checkpointAt:iso(now),phase:tracker.phase==="stopping"?"finished":tracker.phase,
    endedAt:tracker.end?tracker.end.toISOString():null,pauseAt:tracker.pauseAt===null?null:iso(tracker.pauseAt),
    breaks:tracker.breaks.map(b=>({from:iso(b.from),to:iso(b.to)})),
    distanceKm:Math.round(tracker.distanceKm*1000)/1000,fixes:tracker.fixes,gaps:tracker.gaps,
    startPoint:point(tracker.startPoint),endPoint:point(tracker.endPoint),lastPoint:point(tracker.live),
    startPin:tracker.startPin||"",endPin:tracker.endPin||""};
}
function reconcile(local,remote){
  if(!local)return remote;
  if(!remote)return local;
  if(local.tripId===remote.tripId){
    if(remote.phase==="retired")return remote;
    return local.version>remote.version?local:remote;
  }
  if(active(remote)&&active(local))throw Error("Two unfinished trip IDs found for this device. Do not start another trip; contact support.");
  if(active(remote))return remote;
  return Date.parse(local.startedAt)>Date.parse(remote.startedAt)?local:remote;
}
class Recovery {
  constructor({request,connected,now=()=>Date.now(),storage}){
    this.request=request;this.connected=connected;this.now=now;this.storage=storage;
    this.ready=false;this.attached=false;this.sending=false;this.checking=false;
    this.current=null;this.stats={};this.ackId=null;this.ackVersion=0;
    this.lastLocalAt=-Infinity;this.lastSignature="";this.nextSync=0;
    this.message="Connect to Databricks to check for an unfinished trip.";this.warning="";
    this.owner=unique();this.locked=false;this.releaseLock=null;this.lastLease=0;
    try{
      storage=storage||root.localStorage;this.storage=storage;
      this.device=storage.getItem(DEVICE)||unique();
      storage.setItem(DEVICE,this.device);
      if(storage.getItem(DEVICE)!==this.device)throw Error("Storage unavailable");
      const raw=storage.getItem(KEY);
      if(raw){this.current=JSON.parse(raw);if(this.current?.deviceId!==this.device)throw Error("Checkpoint identity mismatch.");}
    }catch(_){this.device=null;this.message="Device storage unavailable or checkpoint unreadable. Recovery cannot safely start.";}
  }
  get pending(){return active(this.current)&&!this.attached?this.current:null;}
  get dirty(){return !!this.current&&(this.ackId!==this.current.tripId||this.ackVersion<this.current.version);}
  canStart(){return this.ready&&this.locked&&this.connected()&&!active(this.current)&&!this.attached&&!this.dirty;}
  async acquire(){
    if(this.locked)return true;
    if(!this.device)return false;
    if(root.navigator?.locks?.request){
      return new Promise(resolve=>{
        Promise.resolve(root.navigator.locks.request("myDriving.trip."+this.device,{ifAvailable:true},lock=>{
          if(!lock){resolve(false);return;}
          this.locked=true;resolve(true);
          return new Promise(done=>{this.releaseLock=done;});
        })).catch(()=>resolve(false));
      });
    }
    // Older WebViews: advisory, expiring device lease. Prefer Web Locks when supported.
    this.warning="This browser uses a device lease for recovery; use only one tracking tab.";
    try{
      const old=JSON.parse(this.storage.getItem(LEASE)||"null");
      if(old&&old.owner!==this.owner&&old.until>this.now())return false;
      this.storage.setItem(LEASE,JSON.stringify({owner:this.owner,until:this.now()+60000}));
      this.locked=JSON.parse(this.storage.getItem(LEASE)||"null")?.owner===this.owner;
      this.lastLease=this.now();return this.locked;
    }catch(_){return false;}
  }
  heartbeat(){
    if(!this.locked||this.releaseLock||this.now()-this.lastLease<5000)return;
    try{
      if(JSON.parse(this.storage.getItem(LEASE)||"null")?.owner!==this.owner)throw Error("Lease lost");
      this.storage.setItem(LEASE,JSON.stringify({owner:this.owner,until:this.now()+60000}));this.lastLease=this.now();
    }catch(_){this.locked=false;this.ready=false;this.message="Another tab took the tracking lease. Reload this tab before tracking again.";}
  }
  release(){
    if(this.releaseLock){this.releaseLock();this.releaseLock=null;}
    else try{if(JSON.parse(this.storage.getItem(LEASE)||"null")?.owner===this.owner)this.storage.removeItem(LEASE);}catch(_){}
    this.locked=false;this.ready=false;
  }
  store(){
    try{
      if(this.current&&!(this.current.phase==="retired"&&!this.dirty))this.storage.setItem(KEY,JSON.stringify(this.current));
      else this.storage.removeItem(KEY);
    }catch(_){this.warning="Device checkpoint storage failed. Keep the app open until Databricks confirms the save.";}
  }
  async check(completed=[]){
    if(this.checking||!this.connected())return false;
    if(!this.device){this.ready=false;return false;}
    if(this.attached){if(this.ready)void this.sync(true);return this.ready;}
    this.checking=true;this.ready=false;this.message="Checking Databricks for unfinished trips…";
    try{
      if(!await this.acquire()){this.message="Another tab is managing trips on this device. Close it, then retry recovery.";return false;}
      const raw=this.storage.getItem(KEY);
      if(raw){const latest=JSON.parse(raw);if(latest?.deviceId!==this.device)throw Error("Checkpoint identity mismatch.");this.current=latest;}
      const data=await this.request("active-trip?deviceId="+encodeURIComponent(this.device),"GET");
      if(!data||!("checkpoint" in data))throw Error("Unexpected recovery response.");
      const remote=data.checkpoint;
      this.ackId=remote?.tripId||null;this.ackVersion=remote?.version||0;
      this.current=reconcile(this.current,remote);
      this.stats=remote&&this.current?.tripId===remote.tripId?data:{gpsMinutes:[],alarmIds:[],diagnostics:[]};
      this.ready=true;this.store();
      if(active(this.current)&&completed.includes(this.current.tripId))this.retire();
      else this.message=this.pending?"Unfinished trip found. Restore it or end it when safely parked.":"No unfinished trip on this device.";
      if(this.dirty)void this.sync(true);
      return true;
    }catch(e){this.message="Recovery check failed: "+e.message;return false;}
    finally{this.checking=false;}
  }
  capture(tracker,route,force=false){
    if(!this.attached||!this.locked||!tracker?.start||!route||tracker.disposed)return;
    const sig=[tracker.phase,+tracker.end,tracker.pauseAt,tracker.startPoint?.t,tracker.endPoint?.t,tracker.startPin,tracker.endPin,tracker.breaks.length].join("|");
    const urgent=force||sig!==this.lastSignature;
    const now=this.now();
    if(!urgent&&now-this.lastLocalAt<5000)return;
    const version=this.current?.tripId===tracker.id?this.current.version+1:1;
    this.current=snapshot(tracker,route,this.device,version,now);
    this.lastSignature=sig;this.lastLocalAt=now;this.store();
    if(urgent)this.nextSync=0;
    void this.sync();
  }
  attach(){this.attached=true;this.lastSignature="";this.lastLocalAt=-Infinity;}
  retire(){
    if(!this.current)return;
    this.current={...this.current,phase:"retired",version:this.current.version+1,checkpointAt:iso(this.now())};
    this.attached=false;this.nextSync=0;this.store();this.message="Finalizing trip checkpoint…";
    void this.sync();
  }
  async sync(force=false){
    if(!this.ready||!this.locked||!this.connected()||this.sending||!this.dirty||(!force&&this.now()<this.nextSync))return;
    const cp=this.current;
    this.sending=true;this.nextSync=this.now()+60000;
    try{
      const result=await this.request("active-trip","POST",cp);
      if(!result?.accepted||result.tripId!==cp.tripId||result.version!==cp.version){
        this.ready=false;this.message="Trip checkpoint conflict. Keep the local app open; reconnect or reload before another trip.";return;
      }
      this.ackId=cp.tripId;this.ackVersion=cp.version;
      // Do not remove a more recent local checkpoint when an older write returns.
      this.store();
      this.message=cp.phase==="retired"?"Trip checkpoint closed in Databricks.":"Trip checkpoint saved to Databricks.";
    }catch(e){this.nextSync=this.now()+15000;this.message="Checkpoint upload pending: "+e.message;}
    finally{this.sending=false;}
  }
  tick(){this.heartbeat();void this.sync();}
}
const api={Recovery,snapshot,reconcile};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveTripRecovery=api;
})(typeof window!=="undefined"?window:globalThis);
