'use strict';
// Real registration transport with the existing in-memory BLE and Supabase fixture.
const fs=require('node:fs'),vm=require('node:vm');
const fixture=fs.readFileSync('scripts/test_cloud_hardware_client.js','utf8');
const harness=fixture.slice(0,fixture.indexOf('async function main(){'));
const scenario=String.raw`
(async()=>{
 await cloud.connect();
 const originalRead=infoChar.readValue;
 async function attempt(error, recover=true, wifiError=false, heartbeatRecovery=false){
  const previous=bluetoothInfo.request_id, before=provisioned.length;let reads=0;
  infoChar.readValue=async()=>{
   if(bluetoothInfo.request_id!==previous){
    reads++;
    bluetoothInfo={...bluetoothInfo,wifi_status:wifiError?'error':'connected',cloud_status:recover&&reads>2?'verified':'error',error:recover&&reads>2?'':error};
    if(bluetoothInfo.cloud_status==='verified'||heartbeatRecovery&&reads>=3)hardwareStatus.last_seen=new Date(now).toISOString();
   }
   return originalRead();
  };
  try {return {result:await cloud.register({}, {ssid:'Fixture network',pass:'fixture-password'}),reads};}
  finally {assert.equal(provisioned.length,before+1,'Recovery must not rewrite credentials');infoChar.readValue=originalRead;}
 }
 for(const error of ['IR observation upload failed (HTTP -11).','Supabase request failed (HTTP 503).','Supabase request failed (HTTP 429).','Supabase request failed: read Timeout (transport -11).']){
  const {result,reads}=await attempt(error);
  assert.equal(result.info.cloud_status,'verified');assert(reads>=3);
 }
 console.log('PASS transient transport/server errors recover within one registration attempt');
 const irRecovery=await attempt('IR observation upload failed (HTTP -11).',false,false,true);
 assert.equal(irRecovery.result.info.cloud_status,'error','The firmware error is retained truthfully');
 assert.equal(irRecovery.result.cloud_state.connection_status,'online');assert(irRecovery.reads>=3);
 console.log('PASS firmware 2.14 IR timeouts can register only after observing a newer real heartbeat');
 const originalRpc=sb.rpc;
 sb.rpc=async(name,args)=>name==='ecotrack_controller_registration_status'?{data:{requires_credentials:false,node:{id:'node-real'},cloud_state:structuredClone(hardwareStatus)},error:null}:originalRpc(name,args);
 assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'reuse');
 hardwareStatus.last_seen=new Date(now-60000).toISOString();
 assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'waiting','An IR timeout cannot override a stale cloud heartbeat');
 hardwareStatus.last_seen=new Date(now).toISOString();
 bluetoothInfo.error='Cloud authentication failed. Reprovision this device.';
 assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'refresh');
 sb.rpc=originalRpc;
 console.log('PASS existing credentials are reused only for a matched recent heartbeat; stale state and authentication still block');

 await assert.rejects(()=>attempt('Cloud authentication failed. Reprovision this device.',false),/authentication failed/);
 await assert.rejects(()=>attempt('Invalid cloud provisioning settings.',false),/Invalid cloud/);
 await assert.rejects(()=>attempt('Wi-Fi connection failed.',false,true),/Wi-Fi connection failed/);
 console.log('PASS authentication, invalid settings, and Wi-Fi failures remain blocking');
 const started=now;
 await assert.rejects(()=>attempt('IR observation upload failed (HTTP -11).',false),error=>error.code==='CLOUD_VERIFICATION_TIMEOUT'&&/read|timeout|timed out/i.test(error.message));
 assert(now-started>=60000&&now-started<62000);
 console.log('PASS persistent upload timeouts stop at the verification deadline without claiming success');
})().catch(error=>{console.error(error);process.exitCode=1;});
`;
vm.runInNewContext(harness+scenario,{require,process,console,Buffer,queueMicrotask,TextEncoder,TextDecoder,Uint8Array,atob,setTimeout,clearTimeout,AbortController,structuredClone},{filename:'cloud-registration-timeout-fixture.js'});
