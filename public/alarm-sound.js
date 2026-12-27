/* Required, short notification pulses; no in-app mute. The device's actual
   audio availability and media volume remain under OS/browser control. */
(function(root){
"use strict";
class AlarmSound {
  constructor({createContext=()=>{
    const Audio=root.AudioContext||root.webkitAudioContext;
    if(!Audio)throw Error("Audio is unavailable on this browser.");
    return new Audio();
  },timeoutMs=3000}={}){
    this.createContext=createContext;this.timeoutMs=timeoutMs;this.context=null;this.initializing=null;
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
    // Request audio unlock synchronously inside the Start/Resume/Test click.
    // Time-bound the attempt, so autoplay blocking cannot stall the UI.
    let attempt;
    try{attempt=Promise.resolve(ctx.resume());}
    catch(_){this.message="Audio could not initialize. Test sound and retry while parked.";return Promise.resolve(false);}
    let timer;
    this.message="Initializing required alarm sound…";
    this.initializing=Promise.race([attempt,new Promise(resolve=>{timer=root.setTimeout(resolve,this.timeoutMs);})])
      .then(()=>this.ready,()=>false)
      .then(ok=>{
        this.message=ok?"Alarm sound ready · required for trips.":"Audio unavailable. Check device audio and tap Test sound or retry while parked.";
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
    if(!this.ready){this.message="Audio interrupted. Keep GPS tracking; test sound while safely parked.";return false;}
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
    }catch(_){this.stop();this.message="Alarm audio could not play. Test sound while safely parked.";return false;}
  }
  async test(){if(!await this.enable())return false;return this.pulse(true);}
  notify(hits){
    if(!hits?.length)return Promise.resolve(false);
    const urgent=hits.some(h=>h.alarm.radiusKm===1);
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
const api={AlarmSound};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveAlarmSound=api;
})(typeof window!=="undefined"?window:globalThis);
