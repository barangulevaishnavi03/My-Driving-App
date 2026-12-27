/* Pure data model and calculations. Shared with Node tests. */
(function (root) {
  "use strict";
  const optionalNumber = (x) => x === "" || x === undefined || x === null ? null : Number(x);
  const localDate = (d = new Date()) => [d.getFullYear(), String(d.getMonth()+1).padStart(2,"0"), String(d.getDate()).padStart(2,"0")].join("-");
  function validDate(x) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(x)) return false;
    const d = new Date(x+"T12:00:00");
    return !Number.isNaN(+d) && localDate(d) === x;
  }
  // Interpret the entered calendar date/time in one local time zone (e.g. IST).
  // UTC arithmetic here avoids browser time-zone-dependent parsing of wall times.
  function tripElapsedMinutes(date, time, endDate, endTime) {
    const validTime = x => /^([01]\d|2[0-3]):[0-5]\d$/.test(x);
    if (!validDate(date) || !validDate(endDate) || !validTime(time) || !validTime(endTime))
      throw Error("Enter valid start and end dates and times.");
    const minutes = (Date.parse(endDate+"T"+endTime+":00Z") - Date.parse(date+"T"+time+":00Z")) / 60000;
    if (!Number.isFinite(minutes) || minutes < 1)
      throw Error("End time must be at least one minute after start time.");
    return minutes;
  }
  // Original GPS timing is retained separately from editable, minute-based legacy fields.
  function isoMs(value) {
    if(typeof value!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)||
       !Number.isFinite(Date.parse(value))||new Date(value).toISOString()!==value)throw Error("Invalid tracking timestamp.");
    return Date.parse(value);
  }
  function normalizeTracking(raw) {
    if(raw===null||raw===undefined)return null;
    if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error("Invalid tracking details.");
    const start=isoMs(raw.startedAt),end=isoMs(raw.endedAt);
    if(end<=start||end-start>14*86400000)throw Error("Invalid tracked journey duration.");
    const offset=v=>{if(!Number.isInteger(v)||v < -840||v>840)throw Error("Invalid tracking time zone.");return v;};
    if(!Array.isArray(raw.breaks)||raw.breaks.length>1000)throw Error("Invalid tracked breaks.");
    let previous=start,breakMs=0;
    const breaks=raw.breaks.map(b=>{
      if(!b||typeof b!=="object"||Array.isArray(b))throw Error("Invalid break.");
      const from=isoMs(b.from),to=isoMs(b.to);
      if(from<previous||to<from||to>end)throw Error("Invalid break sequence.");
      previous=to;breakMs+=to-from;return {from:b.from,to:b.to};
    });
    const activeMs=end-start-breakMs;
    if(activeMs<=0||Math.max(1,Math.round(activeMs/60000))>10080||Math.round(breakMs/60000)>10080)
      throw Error("Invalid tracked driving or break duration.");
    const estimate=raw.estimatedDistanceKm;
    if(typeof estimate!=="number"||!Number.isFinite(estimate)||estimate<0||estimate>100000)throw Error("Invalid GPS distance estimate.");
    const count=v=>{if(!Number.isInteger(v)||v<0||v>1000000)throw Error("Invalid GPS counts.");return v;};
    return {startedAt:raw.startedAt,endedAt:raw.endedAt,startOffsetMinutes:offset(raw.startOffsetMinutes),
      endOffsetMinutes:offset(raw.endOffsetMinutes),breaks,elapsedSeconds:(end-start)/1000,
      activeSeconds:activeMs/1000,breakSeconds:breakMs/1000,breakCount:breaks.length,
      estimatedDistanceKm:estimate,gpsFixCount:count(raw.gpsFixCount),gpsGapCount:count(raw.gpsGapCount)};
  }
  function trackedFields(tracking) {
    const wall=(iso,offset)=>new Date(isoMs(iso)-offset*60000).toISOString();
    const start=wall(tracking.startedAt,tracking.startOffsetMinutes),end=wall(tracking.endedAt,tracking.endOffsetMinutes);
    return {date:start.slice(0,10),time:start.slice(11,16),endDate:end.slice(0,10),endTime:end.slice(11,16),
      duration:Math.max(1,Math.round(tracking.activeSeconds/60)),breakMinutes:Math.round(tracking.breakSeconds/60)};
  }
  function effectiveDrivingMinutes(t){return t.useTrackedTime&&t.tracking?t.tracking.activeSeconds/60:t.duration;}
  function normalize(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("Invalid trip record.");
    const t = {};
    for (const [k,max] of Object.entries({id:100,date:10,time:5,routeName:120,origin:120,destination:120,vehicle:100,roadType:10,traffic:10,fatigue:10,notes:1000})) {
      t[k] = String(raw[k] ?? "").trim();
      if (t[k].length>max) throw Error(k+" is too long.");
    }
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(t.id)) throw Error("Invalid trip ID.");
    if (!validDate(t.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(t.time)) throw Error("Enter a valid date and departure time.");
    if (!t.origin || !t.destination || !t.vehicle) throw Error("Origin, destination and vehicle are required.");
    if (!["City","Highway","Mixed","Unknown","Rail"].includes(t.roadType)) throw Error("Select a road type.");
    if (!["","Light","Moderate","Heavy"].includes(t.traffic) || !["","Low","Moderate","High"].includes(t.fatigue)) throw Error("Invalid traffic or fatigue value.");
    const specs = {odometerStart:[0,10000000],odometerEnd:[0,10000000],distance:[0,100000],duration:[1,10080,true],breakMinutes:[0,10080,true],continuousMinutes:[1,10080,true],maxSpeed:[0,400],fuel:[.01,10000],fuelCost:[0,10000000],otherCost:[0,10000000]};
    for (const [k,[min,max,integer]] of Object.entries(specs)) {
      const value = optionalNumber(raw[k]);
      if (value !== null && (!Number.isFinite(value)||value<min||value>max||(integer&&!Number.isInteger(value)))) throw Error("Invalid "+k+" value.");
      t[k] = value;
    }
    // Old records have no arrival timestamp and retain their existing duration.
    t.endDate = String(raw.endDate ?? "").trim();
    t.endTime = String(raw.endTime ?? "").trim();
    t.breakMinutes ??= 0;
    t.tracking=normalizeTracking(raw.tracking);
    if(raw.useTrackedTime!==undefined&&typeof raw.useTrackedTime!=="boolean")throw Error("Invalid tracked time setting.");
    t.useTrackedTime=raw.useTrackedTime===true;
    if(t.useTrackedTime){
      if(!t.tracking)throw Error("Missing recorded tracking details.");
      const expected=trackedFields(t.tracking);
      for(const k of ["date","time","endDate","endTime","breakMinutes"])
        if(t[k]!==expected[k])throw Error("Recorded timing differs from the trip fields. Turn off recorded timing to make manual corrections.");
      if(t.duration!==null&&t.duration!==expected.duration)throw Error("Driving time differs from tracked time.");
      t.duration=expected.duration;
    }else if (t.endDate || t.endTime) {
      const elapsed = tripElapsedMinutes(t.date, t.time, t.endDate, t.endTime);
      const duration = elapsed - t.breakMinutes;
      if (!Number.isInteger(duration) || duration < 1 || duration > 10080)
        throw Error("Driving time must be 1 to 10,080 minutes after subtracting breaks.");
      if (t.duration !== null && t.duration !== duration)
        throw Error("Driving time must match the recorded start/end times and breaks.");
      t.duration = duration;
    }
    if (t.duration === null) throw Error("Travel duration is required.");
    if (!t.tracking && (t.distance===null || t.distance<.1)) throw Error("Manual trips require a distance of at least 0.1 km.");
    if ((t.odometerStart===null)!==(t.odometerEnd===null)) throw Error("Enter both odometer readings or leave both blank.");
    if (t.odometerStart!==null && (t.distance===null || t.odometerEnd<=t.odometerStart || Math.abs(t.distance-(t.odometerEnd-t.odometerStart))>.11)) throw Error("Distance must match the increasing odometer readings.");
    if (t.continuousMinutes!==null && t.continuousMinutes>t.duration) throw Error("Longest continuous drive cannot exceed total driving time.");
    if (t.breakMinutes===0 && !(t.useTrackedTime&&t.tracking.breakCount) && t.continuousMinutes!==null && t.continuousMinutes!==t.duration) throw Error("With no recorded breaks, continuous and total driving time must match.");
    if (t.maxSpeed!==null && t.distance!==null && t.maxSpeed+0.1<t.distance/(effectiveDrivingMinutes(t)/60)) throw Error("Maximum speed cannot be below calculated average speed.");
    const pin=String(raw.startPincode??"").trim();
    if(pin&&!/^[1-9][0-9]{5}$/.test(pin))throw Error("Enter a valid 6-digit Indian PIN code.");
    t.startPincode=pin;
    const gpsFields=["startLatitude","startLongitude","startAccuracy","startCapturedAt"];
    const absent=gpsFields.map(k=>raw[k]===undefined||raw[k]===null||raw[k]==="");
    if(absent.every(Boolean)){gpsFields.forEach(k=>t[k]=null);}
    else{
      if(absent.some(Boolean))throw Error("Incomplete start GPS capture.");
      const nums=gpsFields.slice(0,3).map(k=>{
        const v=raw[k];
        return typeof v==="number"||(typeof v==="string"&&v.trim())?Number(v):NaN;
      });
      const [lat,lon,accuracy]=nums,captured=raw.startCapturedAt;
      if(!nums.every(Number.isFinite)||lat < -90||lat > 90||lon < -180||lon > 180||accuracy < 0||accuracy > 20000000||
        typeof captured!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(captured)||
        !Number.isFinite(Date.parse(captured))||new Date(captured).toISOString()!==captured)throw Error("Invalid start GPS capture.");
      gpsFields.slice(0,3).forEach((k,i)=>t[k]=nums[i]);
      t.startCapturedAt=captured;
    }
    const endPin=String(raw.endPincode??"").trim();
    if(endPin&&!/^[1-9][0-9]{5}$/.test(endPin))throw Error("Enter a valid 6-digit destination PIN code.");
    t.endPincode=endPin;
    const endFields=["endLatitude","endLongitude","endAccuracy","endCapturedAt"];
    const endAbsent=endFields.map(k=>raw[k]===undefined||raw[k]===null||raw[k]==="");
    if(endAbsent.every(Boolean))endFields.forEach(k=>t[k]=null);
    else{
      if(endAbsent.some(Boolean))throw Error("Incomplete arrival GPS capture.");
      const vals=endFields.slice(0,3).map(k=>typeof raw[k]==="number"||(typeof raw[k]==="string"&&raw[k].trim())?Number(raw[k]):NaN);
      if(!vals.every(Number.isFinite)||Math.abs(vals[0])>90||Math.abs(vals[1])>180||vals[2]<0||vals[2]>20000000)throw Error("Invalid arrival GPS capture.");
      isoMs(raw.endCapturedAt);
      endFields.slice(0,3).forEach((k,i)=>t[k]=vals[i]);t.endCapturedAt=raw.endCapturedAt;
    }
    t.sample=raw.sample===true;
    return t;
  }
  function filterPeriod(trips,period,now=new Date()) {
    if(period==="all")return trips;
    let start=new Date(now);start.setHours(0,0,0,0);
    if(period==="month")start.setDate(1);else start.setDate(start.getDate()-Number(period)+1);
    return trips.filter(t=>t.date>=localDate(start)&&t.date<=localDate(now));
  }
  const sum=(a,f)=>a.reduce((v,t)=>v+f(t),0);
  function summarize(trips){
    const measured=trips.filter(t=>t.distance!==null), distance=sum(measured,t=>t.distance), duration=sum(trips,t=>t.duration), fuelTrips=measured.filter(t=>t.fuel!==null), fuel=sum(fuelTrips,t=>t.fuel);
    const measuredMinutes=sum(measured,effectiveDrivingMinutes);
    const fuelCost=sum(trips,t=>t.fuelCost??0), otherCost=sum(trips,t=>t.otherCost??0);
    const costs=trips.filter(t=>t.fuelCost!==null||t.otherCost!==null);
    return {count:trips.length,distance,distanceCount:measured.length,duration,breakMinutes:sum(trips,t=>t.breakMinutes),fuelEfficiency:fuel>0?sum(fuelTrips,t=>t.distance)/fuel:null,fuelCount:fuelTrips.length,averageSpeed:measuredMinutes?distance/(measuredMinutes/60):null,cost:fuelCost+otherCost,costCount:costs.length,fuelCost,otherCost,sampleCount:trips.filter(t=>t.sample).length};
  }
  function group(trips,key){
    const out=new Map();
    trips.forEach(t=>{const k=key(t);const row=out.get(k)||{name:k,count:0,distance:0,distanceCount:0,duration:0};row.count++;row.distance+=t.distance??0;if(t.distance!==null)row.distanceCount++;row.duration+=t.duration;out.set(k,row)});
    return [...out.values()].sort((a,b)=>b.distance-a.distance);
  }
  function routeGroups(trips){
    const map=new Map();
    trips.forEach(t=>{const key=t.routeName?JSON.stringify(["route",t.routeName.toLocaleLowerCase()]):JSON.stringify([t.origin.toLocaleLowerCase(),t.destination.toLocaleLowerCase()]);const row=map.get(key)||{name:t.routeName||t.origin+" → "+t.destination,count:0,distance:0,distanceCount:0};row.count++;row.distance+=t.distance??0;if(t.distance!==null)row.distanceCount++;map.set(key,row)});
    return [...map.values()].sort((a,b)=>b.count-a.count||b.distance-a.distance);
  }
  function daily(trips,max=10){return group(trips,t=>t.date).sort((a,b)=>a.name.localeCompare(b.name)).slice(-max);}
  function timeOfDay(t){const h=Number(t.time.slice(0,2));return h>=6&&h<12?"Morning (06–12)":h>=12&&h<18?"Afternoon (12–18)":h>=18&&h<22?"Evening (18–22)":"Night (22–06)";}
  function insights(trips){
    if(!trips.length)return [];
    const m=summarize(trips), routes=routeGroups(trips), road=group(trips,t=>t.roadType), times=group(trips,timeOfDay).sort((a,b)=>b.count-a.count);
    const fatigued=trips.filter(t=>t.fatigue==="High").length, fatigueCount=trips.filter(t=>t.fatigue).length;
    const known=trips.filter(t=>t.continuousMinutes!==null||t.breakMinutes===0);
    const maxDrive=known.length?Math.max(...known.map(t=>t.continuousMinutes??t.duration)):null;
    const facts=[
      {title:"Most frequent route",detail:routes[0].name+" · "+routes[0].count+" recorded trip(s)."},
      {title:"Main road type",detail:m.distance>0?road[0].name+" accounts for "+Math.round(road[0].distance/m.distance*100)+"% of recorded distance.":"No positive GPS distance recorded."},
      {title:"Departure pattern",detail:times[0].name+" is the most frequent departure period ("+times[0].count+" trip(s))."},
      {title:"Average driving speed",detail:m.averageSpeed===null?"No measured distance available.":m.averageSpeed.toFixed(1)+" km/h, calculated from trips with measured distance. Not a speeding or safety assessment."},
      {title:"Continuous driving",detail:maxDrive===null?"No longest continuous driving duration entered.": "Longest recorded continuous drive: "+maxDrive+" min (based on "+known.length+" of "+trips.length+" trips)."},
      {title:"Reported fatigue",detail:fatigueCount?fatigued+" of "+fatigueCount+" trips with fatigue entries were marked high.":"No fatigue ratings recorded."},
      {title:"Fuel economy",detail:m.fuelEfficiency===null?"Add fuel consumed in litres to estimate fuel economy.":m.fuelEfficiency.toFixed(1)+" km/l across "+m.fuelCount+" trip(s) with reported fuel consumption."},
      {title:"Travel spending",detail:m.costCount?"₹"+m.cost.toLocaleString("en-IN",{maximumFractionDigits:2})+" in reported fuel and other trip costs across "+m.costCount+" trip(s).":"No expenses entered yet."}
    ];
    if(m.sampleCount)facts.unshift({title:"Sample data included",detail:m.sampleCount+" sample trip(s) are included in these calculations."});
    return facts;
  }
  const api={normalize,localDate,tripElapsedMinutes,normalizeTracking,trackedFields,effectiveDrivingMinutes,filterPeriod,summarize,group,routeGroups,daily,timeOfDay,insights};
  if(typeof module!=="undefined"&&module.exports)module.exports=api;else root.DriveAnalytics=api;
})(typeof window!=="undefined"?window:globalThis);
