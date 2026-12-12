'use strict';
// Isolated model-output fixtures. No database, network, or hardware writes.
const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const context=vm.createContext({Date,DOMException,AbortController,window:{},setTimeout,clearTimeout});
vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/future-cost.js'),'utf8'),context);
const fc=context.window.EcoTrackFutureCost;
const now=Date.parse('2026-10-20T00:00:00Z'),options={now};
const plan={from:'2026-10-21',to:'2026-10-27',hours:'8',days:'everyday'};
const sensor={source:'sensor',tariff:13.24,devices:[{id:'ac-one',name:'Monitored AC',referenceKwh:2,referenceSeconds:7200}]};
// The current calculator accepts an injected prediction service; retired client normalization
// is not part of this contract. Recorded settings pass through to that service unchanged.
const control={source:'controller',tariff:13.24,devices:[{id:'esp-one',name:'Controller AC',settings:{setpoint_c:24,fan_command:'medium',operating_mode:'cool',eco:true}}],predict:async settings=>({kwh:.8,output_unit:'kWh',horizon_hours:1,settings:{...settings}})};
const plain=value=>JSON.parse(JSON.stringify(value));
test('Singapore future periods use calendar boundaries, including leap years and year rollover',()=>{
  assert.deepEqual(plain(fc.periodRange('tomorrow',Date.parse('2026-10-20T16:01:00Z'))),{from:'2026-10-22',to:'2026-10-22'});
  assert.deepEqual(plain(fc.periodRange('week',now)),{from:'2026-10-21',to:'2026-10-27'});
  assert.deepEqual(plain(fc.periodRange('month',Date.parse('2028-01-30T00:00Z'))),{from:'2028-02-01',to:'2028-02-29'});
  assert.deepEqual(plain(fc.periodRange('month',Date.parse('2026-12-10T00:00Z'))),{from:'2027-01-01',to:'2027-01-31'});
});
test('future dates and explicit AC operating hours are required; device wake/sleep cannot supply them',()=>{
  for(const hours of ['',null,undefined,true,-1,25,'invalid'])assert.throws(()=>fc.planDays({...plan,hours,wake_time:'05:00',sleep_time:'17:00'},now),/planned AC hours/);
  for(const from of ['2026-10-20','2026-02-30','invalid'])assert.throws(()=>fc.planDays({...plan,from},now));
  assert.throws(()=>fc.planDays({...plan,to:'2027-10-23'},now),/366/);
  assert.equal(fc.planDays({...plan,hours:'0'},now).reduce((sum,row)=>sum+row.hours,0),0);
});
test('operating weekdays and weekends apply to each calendar date',()=>{
  assert.equal(fc.planDays({...plan,days:'weekdays'},now).reduce((sum,row)=>sum+row.hours,0),40);
  assert.equal(fc.planDays({...plan,days:'weekends'},now).reduce((sum,row)=>sum+row.hours,0),16);
});
test('sensor cost uses covered modeled energy per hour and entered planned hours only',async()=>{
  const result=await fc.calculate(plan,{...sensor,predict:()=>{throw Error('Must not call controls');}},options);
  assert.equal(result.kwh,56);assert.equal(result.cost,741.44);assert.equal(result.plannedUnitHours,56);
  assert.equal(result.devices[0].coverage,2);assert.match(result.basis,/Historical/);assert.match(result.limitation,/not forecast/);
});
test('controller uses the one-hour model, preserves saved flags, and needs no fake environmental inputs',async()=>{
  const result=await fc.calculate(plan,control,options);
  assert(Math.abs(result.kwh-44.8)<1e-8);assert.equal(result.devices[0].settings.eco,true);
  assert.equal(result.devices[0].settings.setpoint_c,24);assert.equal(result.devices[0].coverage,null);
});
test('explicit controller overrides replace corresponding aliases and never write saved controls',async()=>{
  const result=await fc.calculate({...plan,target:'26',mode:'dry',fan:'low'},control,options);
  assert.equal(result.devices[0].settings.temp,26);assert.equal(result.devices[0].settings.mode,'dry');assert.equal(result.devices[0].settings.fan,'low');
  for(const staleAlias of ['setpoint_c','operating_mode','fan_command'])assert(!Object.hasOwn(result.devices[0].settings,staleAlias));
  assert.equal(control.devices[0].settings.setpoint_c,24);assert.equal(control.devices[0].settings.eco,true);
});
test('invalid model units or horizons, missing prediction services, and backend failures stay unavailable',async()=>{
  for(const predict of [async()=>({kwh:1,output_unit:'W',horizon_hours:0}),async()=>({kwh:-1,output_unit:'kWh',horizon_hours:1}),async()=>{throw Error('Backend unavailable');}]){
    const result=await fc.calculate(plan,{...control,predict},options);assert.equal(result.kwh,null);assert.equal(result.cost,null);assert.equal(result.available,false);
  }
  const result=await fc.calculate(plan,{...control,predict:null},options);
  assert.equal(result.kwh,null);assert.match(result.reason,/prediction service is unavailable/);
});
test('missing sensor coverage and partially covered fleets never become zero or a partial total',async()=>{
  for(const missing of [{referenceKwh:null},{referenceSeconds:0},{referenceSeconds:null},{referenceKwh:NaN}]){
    const result=await fc.calculate(plan,{...sensor,devices:[...sensor.devices,{...sensor.devices[0],id:'missing',...missing}]},options);
    assert.equal(result.available,false);assert.equal(result.kwh,null);assert.equal(result.cost,null);assert.equal(result.rows[0].kwh,null);
  }
});
test('real zero energy, zero tariff, and an explicitly closed plan remain zero; missing tariff is unavailable',async()=>{
  const zero=await fc.calculate(plan,{...sensor,devices:[{...sensor.devices[0],referenceKwh:0}]},options);assert.equal(zero.kwh,0);assert.equal(zero.cost,0);
  assert.equal((await fc.calculate(plan,{...sensor,tariff:0},options)).cost,0);
  assert.equal((await fc.calculate(plan,{...sensor,tariff:null},options)).cost,null);
  assert.equal((await fc.calculate({...plan,hours:0},{...sensor,devices:[{...sensor.devices[0],referenceKwh:null}]},options)).kwh,0);
});
test('sensor grouping counts AC loads rather than temperature and pressure chips or multiple monitors',()=>{
  const nodes=[{id:'monitor-one',aircon_id:'ac-one',aircon_name:'Matrix'},{id:'monitor-two',aircon_id:'ac-one',aircon_name:'Matrix'}];
  const result=fc.sensorDevices(nodes,{available:true,devices:[{node_id:'monitor-one',aircon_id:'ac-one',energy_kwh:1,estimated_seconds:3600},{node_id:'monitor-two',aircon_id:'ac-one',energy_kwh:1,estimated_seconds:3600}]});
  assert.equal(result.length,1);assert.equal(result[0].referenceKwh/(result[0].referenceSeconds/3600),1);
  assert.equal(fc.sensorDevices(nodes,{available:false})[0].referenceKwh,null);
  assert.equal(fc.sensorDevices(nodes,{available:true,devices:[{node_id:'monitor-one',aircon_id:'other-ac',energy_kwh:9,estimated_seconds:3600}]})[0].referenceKwh,null);
});
function workspaceForecast({nodes=[],registryDevices=[],selection='',locationFilter=null}={}) {
  const workspace=fs.readFileSync(path.join(__dirname,'../public/js/sensor-workspace.js'),'utf8');
  const start=workspace.indexOf('  function selected()');
  const end=workspace.indexOf('  function telemetryDevices()',start);
  assert(start>=0 && end>start);
  const scope=vm.createContext({Date,URL,page:'logs',nodes,registryDevices,locationFilter,
    controlSnapshot:node=>node.snapshot || {},tariff:()=>13.24,base:()=> 'http://localhost:5000/api/monitoring',
    fetch:async(_url,options)=>{
      const {settings}=JSON.parse(options.body);
      const complete=['temp','mode','fan'].every(field=>settings[field]!=null);
      return {ok:complete,json:async()=>complete?{kwh:.8,output_unit:'kWh',horizon_hours:1,settings}:{error:'Missing explicit settings'}};
    },
    $:()=>({value:selection}),window:{EcoTrackFutureCost:fc}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/js/aircon-state.js'),'utf8'),scope);
  vm.runInContext(workspace.slice(start,end),scope);
  return scope.controllerFutureCostContext();
}

test('controller forecast lists registered ACs and predicts without local history',async()=>{
  const registryDevices=[
    {id:'registry:cloud-one',cloud_node_id:'cloud-one',active:true,aircon_id:'registered-ac',aircon_name:'Registered AC',
      snapshot:{configured_state:{power:false,temp:24,fan:'medium',mode:'cool'}}},
    {id:'registry:unassigned',cloud_node_id:'unassigned',active:true,name:'Unassigned controller'}
  ];
  const result=workspaceForecast({registryDevices});
  assert.deepEqual(plain(result.devices.map(device=>device.id)),['registered-ac']);
  assert.deepEqual(plain(result.devices[0].settings),{temp:24,fan:'medium',mode:'cool'});
  const forecast=await fc.calculate({...plan,device:'registered-ac'}, {...result,source:'controller'},options);
  assert.equal(forecast.deviceCount,1);
  assert.equal(forecast.available,true);
  assert(Math.abs(forecast.kwh-44.8)<1e-8);
  const missing=workspaceForecast({registryDevices:[{...registryDevices[0],snapshot:{}}]});
  const unavailable=await fc.calculate(plan,{...missing,source:'controller'},options);
  assert.equal(unavailable.kwh,null);
  assert.match(unavailable.reason,/Missing explicit settings/);
});

test('controller forecast sends one model field for each saved swing setting',()=>{
  const result=workspaceForecast({registryDevices:[{id:'controller',cloud_node_id:'controller',aircon_id:'ac',
    snapshot:{desired_state:{temp:24,fan:'auto',mode:'cool',swing:true,swing_vertical:false,horizontal_swing:false,swing_horizontal:'on',power:'on'}}}]});
  assert.deepEqual(plain(result.devices[0].settings),{temp:24,fan:'auto',mode:'cool',swing:false,horizontal_swing:'on'});
});

test('controller forecast keeps exact device and room filters and deduplicates AC assignments',()=>{
  const nodes=[{id:'local-one',cloud_node_id:'cloud-one',active:true,aircon_id:'ac-one',aircon_name:'First AC',location:'Room A'}];
  const registryDevices=[
    {id:'registry:cloud-one',cloud_node_id:'cloud-one',monitoring_id:'local-one',aircon_id:'ac-one',aircon_name:'First AC',location:'Room A'},
    {id:'registry:cloud-two',cloud_node_id:'cloud-two',aircon_id:'ac-two',aircon_name:'Second AC',location:'Room B',
      snapshot:{configured_state:{temp:26,fan:'high',mode:'cool'}}}
  ];
  const all=workspaceForecast({nodes,registryDevices});
  assert.deepEqual(plain(all.devices.map(device=>device.id)),['ac-one','ac-two']);
  const selected=workspaceForecast({nodes,registryDevices,selection:'cloud-two'});
  assert.equal(selected.devices.length,1);
  assert.equal(selected.devices[0].id,'ac-two');
  assert.equal(selected.devices[0].settings.temp,26);
  const room=workspaceForecast({nodes,registryDevices,locationFilter:'Room B'});
  assert.deepEqual(plain(room.devices.map(device=>device.id)),['ac-two']);
});

test('AC selection remains exact and duplicate identities are rejected',async()=>{
  assert.equal((await fc.calculate({...plan,device:'ac-one'},sensor,options)).deviceCount,1);
  await assert.rejects(fc.calculate({...plan,device:'missing'},sensor,options),/No AC units/);
  await assert.rejects(fc.calculate(plan,{...sensor,devices:[...sensor.devices,...sensor.devices]},options),/identities/);
});
test('prediction workers are bounded, repeated settings are reused, and cancellation stops the plan',async()=>{
  let active=0,max=0,calls=0;
  const devices=Array.from({length:8},(_,i)=>({id:'esp-'+i,name:'AC '+i,settings:{...control.devices[0].settings,setpoint_c:16+i}}));
  const predict=async()=>{calls++;active++;max=Math.max(max,active);await new Promise(resolve=>setTimeout(resolve,5));active--;return {kwh:1,output_unit:'kWh',horizon_hours:1};};
  await fc.calculate(plan,{...control,devices,predict},options);assert(max<=3);assert.equal(calls,8);
  calls=0;await fc.calculate(plan,{...control,devices:devices.map(device=>({...device,settings:{}})),predict},options);assert.equal(calls,1);
  const abort=new AbortController();abort.abort();await assert.rejects(fc.calculate(plan,control,{...options,signal:abort.signal}),/Cancelled/);
});
