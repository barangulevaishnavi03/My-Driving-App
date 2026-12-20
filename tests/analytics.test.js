const assert=require("node:assert/strict");
const A=require("../public/analytics.js");
const base={id:"test-1",date:"2026-12-20",time:"08:00",origin:"Pune",destination:"Mumbai",vehicle:"Car",roadType:"Highway",distance:150,duration:180,breakMinutes:15,continuousMinutes:90,fuel:10,fuelCost:1000};
const t=A.normalize(base), t2=A.normalize({...base,id:"test-2",distance:50,duration:60,continuousMinutes:30,fuel:5,fuelCost:500,otherCost:100,roadType:"City"});
const m=A.summarize([t,t2]);assert.equal(m.distance,200);assert.equal(m.duration,240);assert.equal(m.averageSpeed,50);assert.equal(m.fuelEfficiency,200/15);assert.equal(m.cost,1600);assert.equal(A.routeGroups([t,t2])[0].count,2);assert.equal(A.filterPeriod([t],7,new Date(2026,11,21)).length,1);assert.equal(A.filterPeriod([t],7,new Date(2027,0,1)).length,0);
assert.throws(()=>A.normalize({...base,odometerStart:10,odometerEnd:20}));assert.throws(()=>A.normalize({...base,distance:-1}));assert.throws(()=>A.normalize({...base,continuousMinutes:181}));assert.throws(()=>A.normalize({...base,date:"2026-02-30"}));assert.throws(()=>A.normalize({...base,maxSpeed:10}));
assert.equal(A.summarize([A.normalize({...base,fuel:"",fuelCost:""})]).fuelEfficiency,null);
console.log("Analytics tests passed.");
