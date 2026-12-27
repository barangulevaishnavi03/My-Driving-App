/* Required, short notification pulses; no in-app mute. The device's actual
   audio availability and media volume remain under OS/browser control. */
(function(root){
"use strict";
// Browser notifications are generated only for newly triggered foreground GPS
// alarms. Permission is requested on the user gesture that starts/resumes.
class AlarmNotifications {
  constructor({notification=()=>root.Notification,serviceWorker=()=>root.navigator?.serviceWorker,register=true}={}){
    this.notification=notification;this.serviceWorker=serviceWorker;this.requested=false;this.registration=null;
    this.message="Allow device notifications when asked to receive named alarms.";
    if(register)this.register();
  }
  register(){
    if(this.registration)return this.registration;
    const sw=this.serviceWorker();
    if(!sw?.register)return null;
    // This worker does not intercept requests, cache files or track location.
    try{
      this.registration=Promise.resolve(sw.register("/alarm-notifications-sw.js")).then(async registration=>{
        if(registration?.active)return registration;
        let timer;
        try{return await Promise.race([sw.ready,new Promise(resolve=>{timer=root.setTimeout(()=>resolve(null),4000);})]);}
        finally{if(timer!==undefined)root.clearTimeout(timer);}
      }).catch(()=>null);
      const pending=this.registration;
      pending.then(reg=>{if(!reg&&this.registration===pending)this.registration=null;});
    }catch(_){this.registration=null;}
    return this.registration;
  }
  status(){
    const N=this.notification();
    if(!N)return "Device notifications unavailable. Named alerts still appear in the dashboard.";
    if(N.permission==="granted")return this.message.startsWith("Device notification could not")?this.message:"Device notifications allowed.";
    if(N.permission==="denied")return "Notifications blocked by the browser. Named alerts and sound still work in the dashboard.";
    return "Allow device notifications when asked; named alerts always appear in the dashboard.";
  }
  requestPermission(){
    const N=this.notification();
    if(!N||N.permission!=="default"||this.requested||typeof N.requestPermission!=="function")return;
    this.requested=true;
    try{Promise.resolve(N.requestPermission()).catch(()=>{});}catch(_){}
  }
  async show(hits){
    const N=this.notification();
    if(!N||N.permission!=="granted"||!hits?.length)return false;
    const registration=await this.register();
    if(N.permission!=="granted")return false;
    let ok=true;
    // Each threshold has its own tag; the existing trip alarm dedupe ensures
    // no duplicate or replay of a previously triggered alarm.
    for(const {alarm,distanceKm} of hits){
      const title=alarm.name;
      const body="Within "+Math.round(alarm.radiusKm*1000).toLocaleString("en-IN")+" m · "+Math.round(distanceKm*1000).toLocaleString("en-IN")+" m away. My Driving App";
      const options={body,tag:"driving-alarm-"+alarm.id,renotify:true};
      try{
        if(registration?.showNotification)await registration.showNotification(title,options);
        else new N(title,options);
      }catch(_){ok=false;}
    }
    this.message=ok?"Device notifications allowed.":"Device notification could not be displayed. Named alerts and sound remain available in the dashboard.";
    return ok;
  }
}
class AlarmSound {
  constructor({createContext=()=>{
    const Audio=root.AudioContext||root.webkitAudioContext;
    if(!Audio)throw Error("Audio is unavailable on this browser.");
    return new Audio();
  },timeoutMs=3000,notifications=new AlarmNotifications()}={}){
    this.createContext=createContext;this.notifications=notifications;this.timeoutMs=timeoutMs;this.context=null;this.initializing=null;
    this.scheduled=[];this.generation=0;this.pendingUrgent=false;
    this.message="Alarm sound is required and starts automatically with Start/Resume Trip.";
  }
  get ready(){return this.context?.state==="running";}
  get unlocking(){return !!this.initializing;}
  enable(){
    if(this.ready){this.message="Alarm sound ready · required for trips.";return Promise.resolve(true);}
    if(this.initializing)return this.initializing;
    let ctx;
    try{
      if(!this.context||this.context.state==="closed")this.context=this.createContext();
      ctx=this.context;
    }catch(_){this.message="Alarm audio is unavailable on this device.";return Promise.resolve(false);}
    // Request audio unlock synchronously inside the Start/Resume click.
    // Time-bound the attempt, so autoplay blocking cannot stall the UI.
    let attempt;
    try{attempt=Promise.resolve(ctx.resume());}
    catch(_){this.message="Audio could not initialize. Check device audio and retry while parked.";return Promise.resolve(false);}
    let timer;
    this.message="Initializing required alarm sound…";
    this.initializing=Promise.race([attempt,new Promise(resolve=>{timer=root.setTimeout(resolve,this.timeoutMs);})])
      .then(()=>this.ready,()=>false)
      .then(ok=>{
        this.message=ok?"Alarm sound ready · required for trips.":"Audio unavailable. Check device audio and retry while parked.";
        return ok;
      }).finally(()=>{if(timer!==undefined)root.clearTimeout(timer);this.initializing=null;});
    return this.initializing;
  }
  stop(){
    this.generation++;this.pendingUrgent=false;
    for(const osc of this.scheduled){try{osc.stop();}catch(_){}}
    this.scheduled=[];
  }
  pulse(urgent=false){
    if(!this.ready){this.message="Audio interrupted. Keep GPS tracking; check device audio while safely parked.";return false;}
    this.stop();
    try{
      const ctx=this.context,start=ctx.currentTime+0.025;
      const durations=urgent?[0.14,0.14,0.20]:[0.22,0.22];
      let offset=0;
      for(const duration of durations){
        const osc=ctx.createOscillator(),gain=ctx.createGain();
        osc.type="sine";osc.frequency.setValueAtTime(urgent?880:660,start+offset);
        gain.gain.setValueAtTime(0,start+offset);
        gain.gain.linearRampToValueAtTime(0.16,start+offset+0.018);
        gain.gain.setValueAtTime(0.16,start+offset+duration-0.025);
        gain.gain.linearRampToValueAtTime(0,start+offset+duration);
        osc.connect(gain);gain.connect(ctx.destination);
        osc.onended=()=>{this.scheduled=this.scheduled.filter(x=>x!==osc);try{osc.disconnect();gain.disconnect();}catch(_){}};
        this.scheduled.push(osc);
        osc.start(start+offset);osc.stop(start+offset+duration);
        offset+=duration+0.10;
      }
      return true;
    }catch(_){this.stop();this.message="Alarm audio could not play. Check device audio while safely parked.";return false;}
  }
  enableNotifications(){this.notifications?.requestPermission();}
  notificationStatus(){return this.notifications?.status()||"Device notifications unavailable.";}
  notify(hits){
    if(!hits?.length)return Promise.resolve(false);
    // Notification failure/permission denial never blocks audio or database logging.
    try{void Promise.resolve(this.notifications?.show(hits)).catch(()=>{});}catch(_){}
    const urgent=hits.some(h=>h.alarm.radiusKm<=0.2||h.alarm.radiusKm===1);
    if(this.ready)return Promise.resolve(this.pulse(urgent));
    // Previously unlocked audio may resume without another gesture. Combine
    // simultaneous pending alerts; never replay after the trip is paused/stopped.
    this.pendingUrgent=this.pendingUrgent||urgent;
    const generation=this.generation;
    return this.enable().then(ok=>{
      if(generation!==this.generation)return false;
      const priority=this.pendingUrgent;this.pendingUrgent=false;
      if(!ok)return false;
      return this.pulse(priority);
    });
  }
}
const api={AlarmSound,AlarmNotifications};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveAlarmSound=api;
})(typeof window!=="undefined"?window:globalThis);
