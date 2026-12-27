/* Short synthesized speech-free alert pulses (not music).
   Playback only after a user gesture; background delivery is not promised. */
(function(root){
"use strict";
class AlarmSound {
  constructor({createContext=()=>{
    const Audio=root.AudioContext||root.webkitAudioContext;
    if(!Audio)throw Error("Audio is unavailable on this browser.");
    return new Audio();
  }}={}){
    this.createContext=createContext;this.context=null;this.enabled=false;this.unlocking=false;
    this.scheduled=[];this.generation=0;this.message="Sound off. Enable and test while parked.";
  }
  get ready(){return this.enabled&&this.context?.state==="running";}
  async enable(){
    if(this.unlocking)return false;
    this.unlocking=true;const generation=++this.generation;
    try{
      if(!this.context||this.context.state==="closed")this.context=this.createContext();
      // resume() is called synchronously from the actual button click handler.
      if(this.context.state!=="running")await this.context.resume();
      if(generation!==this.generation)return false;
      this.enabled=this.context.state==="running";
      this.message=this.enabled?"Alarm sound enabled.":"Audio blocked. Tap Enable sound again.";
      return this.enabled;
    }catch(_){this.enabled=false;this.message="Could not enable sound. Check your browser and device volume.";return false;}
    finally{this.unlocking=false;}
  }
  stop(){
    this.generation++;
    for(const item of this.scheduled){try{item.stop();}catch(_){}}
    this.scheduled=[];
  }
  mute(){
    this.stop();this.enabled=false;this.message="Alarm sound muted; GPS alarms and logs remain active.";
  }
  pulse(urgent=false){
    if(!this.ready){
      if(this.enabled){this.enabled=false;this.message="Audio paused by the device. Enable sound again while parked.";}
      return false;
    }
    this.stop();
    try{
      const ctx=this.context,start=ctx.currentTime+0.025;
      // Distinct short alert patterns: two soft pulses (5 km), three quicker pulses (1 km).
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
    }catch(_){this.stop();this.enabled=false;this.message="Sound could not play. Enable and test sound again.";return false;}
  }
  async test(){if(!this.ready&&!await this.enable())return false;return this.pulse(true);}
  notify(hits){if(!hits?.length)return false;return this.pulse(hits.some(h=>h.alarm.radiusKm===1));}
}
const api={AlarmSound};
if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveAlarmSound=api;
})(typeof window!=="undefined"?window:globalThis);
