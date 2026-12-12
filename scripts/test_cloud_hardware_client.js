const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
let now = Date.parse('2026-10-08T16:00:00Z');
class TestDate extends Date { static now() { return now; } }
// Advance short BLE/polling waits without expiring healthy cloud request deadlines.
// Long transport timers remain cancellable and are forced only by the timeout case.
function testSetTimeout(callback, ms) {
 if(ms<=700){
  const timer={fixtureTimer:true,cancelled:false};let turns=64;
  const tick=()=>{if(timer.cancelled)return;if(turns-->0){queueMicrotask(tick);return;}now+=ms;callback();};
  queueMicrotask(tick);return timer;
 }
 return setTimeout(callback,ms);
}
function testClearTimeout(timer){if(timer?.fixtureTimer)timer.cancelled=true;else clearTimeout(timer);}
let bluetoothInfo={device_id:'esp32s3-001122334455',cloud_protocol:1,wifi_status:'unconfigured',cloud_status:'unconfigured',firmware_version:'cloud-ir-receiver-1.0',capabilities:{ir_receiver:true,ir_transmitter:false}};
let hardwareStatus={node_id:'node-real',device_id:bluetoothInfo.device_id,last_seen:new Date(now).toISOString(),capabilities:{ir_receiver:true,ir_transmitter:false},latest_ir:null};
let rpcError=null, readError=null, responseMode='complete', wireParts=[], provisioned=[], requests=[], disconnected=false, queued=null;
const storage={ecoTrack_nodes:JSON.stringify([{node_id:'old',wifi_password:'must-remove',device_token:'must-remove'}])};
const checkList=[];const notifications=[];let pickerCalls=0,connectCalls=0,disconnectCalls=0;
const infoChar={readValue:async()=>new DataView(new TextEncoder().encode(JSON.stringify(bluetoothInfo)).buffer)};
const writeChar={writeValueWithResponse:async bytes=>{
 const packet=Buffer.from(bytes); const text=packet.toString('utf8'); const header=text.match(/^([^:]+):(\d+):(\d+):/);
 assert(header); const index=Number(header[2]), total=Number(header[3]);
 if(index===0)wireParts=[];
 assert.equal(index,wireParts.length); wireParts.push(packet.subarray(Buffer.byteLength(header[0])));
 if(wireParts.length===total){
  const config=JSON.parse(Buffer.concat(wireParts).toString('utf8')); provisioned.push(config);
  bluetoothInfo={...bluetoothInfo,request_id:config.request_id,wifi_status:'connected',cloud_status:config.supabase_url?'verified':'unconfigured',ip_address:'10.2.3.4',wifi_ssid:config.ssid,rssi:-71};
  hardwareStatus.last_seen=new Date(now).toISOString();
 }
}};
let captureReads=0,captureFresh=true,captureUnavailable=false, captureFixture=null;
const captureChar={readValue:async()=>{
 captureReads++;
 const capture = captureFixture?.[Math.min(captureReads - 1, captureFixture.length - 1)] ||
  {sequence:captureFresh&&captureReads>1?8:7,raw_count:20,protocol:'DAIKIN64',state:{power:true,temp:22,mode:'cool',fan:'high'}};
 return new DataView(new TextEncoder().encode(JSON.stringify(capture)).buffer);
}};
const service={getCharacteristic:async id=>{
 if(id.startsWith('b80301f3')&&captureUnavailable)throw Object.assign(new Error('No Characteristics matching UUID found'),{name:'NotFoundError'});
 return id.startsWith('beb5483e')?infoChar:id.startsWith('b80301f3')?captureChar:writeChar;
}};
const disconnectHandlers=[];
const device={name:'EcoTrack-'+bluetoothInfo.device_id,addEventListener(name,callback){if(name==='gattserverdisconnected')disconnectHandlers.push(callback);},gatt:{connected:true,connect:async()=>{connectCalls++;device.gatt.connected=true;return {getPrimaryService:async()=>service};},disconnect(){disconnectCalls++;disconnected=true;this.connected=false;for(const callback of disconnectHandlers)callback();}}};
const sb={
 rpc:async(name,args)=>{
  requests.push({name,args:structuredClone(args)}); if(rpcError)return {data:null,error:rpcError};
  if(name==='ecotrack_register_cloud_device')return {data:{node:{id:'node-real'},device_token:'a'.repeat(64)},error:null};
  assert.equal(name,'ecotrack_cloud_request');
  queued={id:args.p_request_id,node_id:args.p_node_id,kind:args.p_kind,payload:args.p_payload,status:'queued',created_at:new Date(now).toISOString()};
  return {data:queued,error:null};
 },
 from(table){
  let key,value;
  const query={select(){return query;},eq(k,v){key=k;value=v;return query;},
   maybeSingle:async()=>{
    if(readError)return {data:null,error:readError};
    if(table==='nodes')return {data:{id:'node-real'},error:null};
    if(table==='ecotrack_device_state')return {data:hardwareStatus,error:null};
    if(table==='ecotrack_device_commands'){
     assert.equal(value,queued.id);
     const result=responseMode==='wrong-id'?{command_id:'other',success:true}:{command_id:queued.id,success:true,rssi:-71,protocol:'DAIKIN2',raw_data:'3500,1750,450,1300',hex:'0x1234'};
     return {data:{...queued,status:responseMode==='pending'?'queued':responseMode==='failed'?'failed':'completed',result:responseMode==='failed'?{error:'Receiver rejected request'}:result},error:null};
    }
    throw new Error('Unexpected table '+table);
   },then(resolve,reject){return Promise.resolve({data:[hardwareStatus],error:readError}).then(resolve,reject);}
  }; return query;
 }
};
const root={CustomEvent:class{constructor(type,options){this.type=type;this.detail=options.detail;}},dispatchEvent:event=>notifications.push(event),supabaseClient:sb,crypto:crypto.webcrypto,navigator:{bluetooth:{requestDevice:async options=>{pickerCalls++;assert.equal(options.filters[0].namePrefix,'EcoTrack-');return device;}}},performance:{now:()=>now},ECOTRACK_CONFIG:{supabaseUrl:'https://test.supabase.co',supabaseKey:'sb_publishable_fixture'},localStorage:{getItem:k=>storage[k]||null,setItem:(k,v)=>storage[k]=v}};
const context=vm.createContext({window:root,Date:TestDate,TextEncoder,TextDecoder,Uint8Array,atob,console,setTimeout:testSetTimeout,clearTimeout:testClearTimeout,AbortController});
vm.runInContext(fs.readFileSync('public/js/hardware-cloud.js','utf8'),context);
const cloud=root.EcoTrackHardwareCloud;
async function main(){
 const modern={...hardwareStatus,firmware_version:'cloud-ir-device-2.11-latched-battery'};
 assert.equal(cloud.describe({...modern,last_seen:new Date(now-14999).toISOString()}),'online');
 assert.equal(cloud.describe({...modern,last_seen:new Date(now-15001).toISOString()}),'offline');
 assert.equal(cloud.describe({...modern,last_seen:new Date(now-15001).toISOString(),sleeping_until:new Date(now+1000).toISOString()}),'sleeping');
 assert.equal(cloud.describe({...modern,firmware_version:'cloud-ir-receiver-1.0',last_seen:new Date(now-30000).toISOString()}),'online');
 checkList.push('Current firmware expires after 15 seconds while scheduled sleep and older firmware retain their expected status');
 assert(!storage.ecoTrack_nodes.includes('must-remove'));checkList.push('Legacy passwords and device credentials removed from node cache');
 assert.equal((await cloud.connect()).device_id,bluetoothInfo.device_id);checkList.push('Actual BLE GATT identity is read');
 const beforeIR=requests.length;
 await assert.rejects(()=>cloud.learnNearby(bluetoothInfo.device_id),/updated sketch for Bluetooth IR detection/);
 bluetoothInfo.capabilities.ble_ir_monitor=true;captureReads=0;
 captureUnavailable=true;
 await assert.rejects(()=>cloud.learnNearby(bluetoothInfo.device_id),error=>error.code==='BLE_CAPTURE_UNAVAILABLE'&&/old Windows Bluetooth pairing/.test(error.message)&&!/b80301f3/.test(error.message));
 assert.equal(requests.length,beforeIR);captureUnavailable=false;
 checkList.push('Missing IR characteristic shows actionable firmware/pairing instructions without a cloud write or a raw UUID');
 const nearby=await cloud.learnNearby(bluetoothInfo.device_id);
 assert.equal(nearby.sequence,8);assert.equal(nearby.protocol,'DAIKIN64');assert.equal(nearby.state.temp,22);assert.equal(requests.length,beforeIR);
 checkList.push('Fresh Bluetooth IR metadata is captured before registration without a Supabase request');
 captureReads=0;
 captureFixture=[{sequence:8}, {sequence:9,raw_count:230,protocol:'UNKNOWN'}, {sequence:10,raw_count:227,protocol:'TCL112AC'}];
 assert.equal((await cloud.learnNearby(bluetoothInfo.device_id)).protocol,'TCL112AC','Keep listening when raw-only data arrives before a decoded signal');
 captureReads=0;
 captureFixture=[{sequence:10}, {sequence:11,raw_count:227,protocol:'UNKNOWN'}];
 await assert.rejects(()=>cloud.learnNearby(bluetoothInfo.device_id), /could not be decoded/i);
 captureFixture=null;
 captureFresh=false;captureReads=0;
 await assert.rejects(()=>cloud.learnNearby(bluetoothInfo.device_id),/No new IR signal/);assert.equal(requests.length,beforeIR);
 await assert.rejects(()=>cloud.learnNearby('other-device'),/Reconnect the selected device/);captureFresh=true;
 checkList.push('Old captures, missing firmware support, and mismatched hardware cannot pass nearby detection');
 await cloud.provision({ssid:'Campus network',pass:'  spaced-password  '});
 assert.equal(provisioned[0].pass,'  spaced-password  ');checkList.push('Credentials are written to BLE and whitespace is preserved');
 const longSSID='Campus-'+ '\u7f51'.repeat(6);
 const registration=await cloud.register({room_id:null,brand:null},{ssid:longSSID,pass:'secure-password'});
 assert.equal(provisioned.at(-1).ssid,longSSID);assert(wireParts.length>1);assert(!disconnected);assert(registration.cloud_state);checkList.push('Chunked Unicode provisioning verifies a cloud heartbeat while keeping BLE available for metadata-save retry');
 assert.equal(cloud.pendingRegistrations().includes('node-real'),true);
 cloud.completeRegistration('node-real');assert.equal(cloud.pendingRegistrations().length,0);assert(disconnected);
 checkList.push('A cloud registration stays a pending draft until metadata completion explicitly clears it');
 const cloudArgs=requests.find(item=>item.name==='ecotrack_register_cloud_device').args;
 assert(!JSON.stringify(cloudArgs).includes('secure-password')); assert(!JSON.stringify(storage).includes('secure-password'));checkList.push('Wi-Fi password is never sent to a Supabase registration RPC or localStorage');
 let pong=await cloud.ping('node-real');assert.equal(pong.success,true);assert.equal(pong.source,'supabase');assert.equal(pong.rssi,-71);assert(Number.isInteger(pong.round_trip_ms));checkList.push('Ping requires a matching device acknowledgement and measured round trip');
 responseMode='wrong-id';await assert.rejects(()=>cloud.ping('node-real'),/Invalid hardware acknowledgement/);checkList.push('Mismatched acknowledgement rejected');
 responseMode='failed';await assert.rejects(()=>cloud.learn('node-real'),/Receiver rejected request/);checkList.push('Device failures are surfaced');
 responseMode='pending';await assert.rejects(()=>cloud.request('node-real','ping',{}, {timeoutMs:1500}),error=>error.code==='ACK_TIMEOUT');checkList.push('Queue persistence alone never becomes a successful ping');
 responseMode='complete';hardwareStatus.sleeping_until=new Date(now+60000).toISOString();await assert.rejects(()=>cloud.ping('node-real'),error=>error.code==='DEVICE_SLEEPING');checkList.push('Deep-sleep status prevents false online diagnostics');
 const config=await cloud.request('node-real','configure',{interval_seconds:30,wake_time:'06:00',sleep_time:'22:00'},{wait:false});assert.equal(config.status,'queued');checkList.push('Schedule queue is explicit while the device sleeps');
 delete hardwareStatus.sleeping_until;
 await assert.rejects(()=>cloud.control('node-real',{state:{temp:22}}),error=>error.code==='RECEIVER_ONLY');checkList.push('Receiver-only device rejects AC control');
 hardwareStatus.capabilities.ir_transmitter=true;
 const control=await cloud.control('node-real',{aircon_id:'ac-real',protocol:'DAIKIN2',state:{power:'on',temp:22,mode:'cool',fan:'auto'}});assert.equal(control.command_status,'queued');checkList.push('Transmitter command remains queued until hardware acknowledges');
 await assert.rejects(()=>cloud.latest('node-real'),/No actual IR capture/);
 hardwareStatus.latest_ir={raw_data:'3500,1750,450,1300',protocol:'DAIKIN2',sequence:4};assert.equal((await cloud.latest('node-real')).sequence,4);checkList.push('Latest IR capture comes from the cloud device record');
 hardwareStatus.last_seen=new Date(now-60000).toISOString();assert.equal((await cloud.getStatus('node-real')).connection_status,'offline');checkList.push('Old heartbeat is offline even when its database row still exists');
 const beforeOffline=requests.length;
 await assert.rejects(()=>cloud.control('node-real',{state:{power:'on'}}),error=>error.code==='NODE_OFFLINE');
 assert.equal(requests.length,beforeOffline,'Offline IR must not queue a command');
 rpcError={code:'PGRST202',message:'Function missing'};await assert.rejects(()=>cloud.request('node-real','ping'),/supabase_cloud_hardware_migration/);checkList.push('Missing cloud deployment produces actionable setup error');
 rpcError=null;readError={code:'42501',message:'Access denied'};await assert.rejects(()=>cloud.getStatus('node-real'),/Access denied/);checkList.push('Database permission failures remain failures');
 readError=null; rpcError=null;
 const beforeResume=provisioned.length;
 const resumed=await cloud.resume();
 assert.equal(resumed.device_id,bluetoothInfo.device_id); assert.equal(provisioned.length,beforeResume);
 checkList.push('Previously authorized ESP32 reconnects by reading live BLE info without rewriting Wi-Fi');
 const beforeDropWrites=provisioned.length,beforeDropRpcs=requests.length;
 device.gatt.disconnect();
 await assert.rejects(()=>cloud.readInfo(),error=>error.code==='BLE_DISCONNECTED');
 const reconnected=await cloud.reconnect(bluetoothInfo.device_id);
 assert.equal(reconnected.device_id,bluetoothInfo.device_id);assert.equal(device.gatt.connected,true);assert.equal(provisioned.length,beforeDropWrites);assert.equal(requests.length,beforeDropRpcs);
 checkList.push('A dropped GATT session reconnects to the same live ESP32 without changing Wi-Fi or Supabase');
 const actualId=bluetoothInfo.device_id;bluetoothInfo.device_id='esp32s3-ffeeddccbbaa';
 await assert.rejects(()=>cloud.register({}, {ssid:'Campus network',pass:'fixture-network-password'},actualId),error=>error.code==='BLE_DEVICE_MISMATCH');
 assert.equal(requests.length,beforeDropRpcs);bluetoothInfo.device_id=actualId;
 await assert.rejects(()=>cloud.connect('esp32s3-ffeeddccbbaa'),error=>error.code==='BLE_DEVICE_MISMATCH');
 assert.equal(device.gatt.connected,false);await cloud.connect(actualId);
 checkList.push('Wrong Bluetooth identity is disconnected and cannot rotate another controller credential');
 const originalChooser=root.navigator.bluetooth.requestDevice;
 root.navigator.bluetooth.requestDevice=async()=>{throw Object.assign(new Error('User cancelled the chooser.'),{name:'NotFoundError'});};
 await assert.rejects(()=>cloud.connect(actualId,{forcePicker:true}),error=>error.code==='BLE_DISCONNECTED'&&/No device was selected/.test(error.message));
 root.navigator.bluetooth.requestDevice=originalChooser;await cloud.connect(actualId);
 checkList.push('Cancelled device selection leaves an actionable reconnect error');
 const beforeReusePicker=pickerCalls,beforeReuseConnect=connectCalls,beforeReuseDrop=disconnectCalls,beforeReuseRpcs=requests.length,beforeReuseWrites=provisioned.length;
 const healthy=await cloud.reconnect(bluetoothInfo.device_id);
 assert.equal(healthy.device_id,bluetoothInfo.device_id);assert.equal(pickerCalls,beforeReusePicker);assert.equal(connectCalls,beforeReuseConnect);assert.equal(disconnectCalls,beforeReuseDrop);
 checkList.push('Reconnect on a healthy link reads the selected ESP32 without disconnecting or reopening the chooser');
 const savedRead=infoChar.readValue;let recoveredReads=0;
 infoChar.readValue=async()=>{if(++recoveredReads===1)throw new DOMException('Temporary GATT handle failure.','NetworkError');return savedRead();};
 const recovered=await cloud.reconnect(bluetoothInfo.device_id);infoChar.readValue=savedRead;
 assert.equal(recovered.device_id,bluetoothInfo.device_id);assert.equal(recoveredReads,2);assert.equal(connectCalls,beforeReuseConnect+1);assert.equal(disconnectCalls,beforeReuseDrop);
 assert.equal(requests.length,beforeReuseRpcs);assert.equal(provisioned.length,beforeReuseWrites);
 const fresh=notifications.filter(event=>event.type==='ecotrack:bluetooth-info').at(-1);
 assert.equal(fresh.detail.info.device_id,bluetoothInfo.device_id);assert.equal(fresh.detail.info.firmware_version,bluetoothInfo.firmware_version);
 checkList.push('A temporary read failure re-discovers handles once on the existing link and publishes fresh info without any writes');
 let failedReads=0;
 infoChar.readValue=async()=>{failedReads++;throw new DOMException('Persistent GATT read error.','NetworkError');};
 await assert.rejects(()=>cloud.reconnect(bluetoothInfo.device_id),error=>error.code==='BLE_CONNECTION_FAILED'&&error.bluetooth_connected===true&&error.original_code===19&&error.cause instanceof DOMException&&/Persistent GATT read error/.test(error.message)&&error.operation==='reading device information');
 infoChar.readValue=savedRead;
 assert.equal(failedReads,2);assert.equal(disconnectCalls,beforeReuseDrop);assert.equal(requests.length,beforeReuseRpcs);assert.equal(provisioned.length,beforeReuseWrites);
 checkList.push('Persistent read failures are bounded, keep the original diagnostic, and do not claim disconnection or replay provisioning');
 const beforeInvalid=requests.length;
 await assert.rejects(()=>cloud.register({}, {ssid:'Campus network',pass:''}),/8..63 bytes/);
 assert.equal(requests.length,beforeInvalid);
 checkList.push('Invalid credentials cannot rotate or recreate a cloud device credential');
 let activeReads=0,maxReads=0;
 const originalRead=infoChar.readValue;
 infoChar.readValue=async()=>{activeReads++;maxReads=Math.max(maxReads,activeReads);await Promise.resolve();const result=await originalRead();activeReads--;return result;};
 await Promise.all([cloud.readInfo(),cloud.readInfo()]);
 assert.equal(maxReads,1); infoChar.readValue=originalRead;
 checkList.push('Concurrent UI reads are serialized into one GATT operation at a time');
 infoChar.readValue=async()=>{throw Object.assign(new Error('GATT Error Unknown.'),{name:'NetworkError'});};
 await assert.rejects(()=>cloud.readInfo(),error=>error.code==='BLE_CONNECTION_FAILED'&&/Reconnect/.test(error.message));
 infoChar.readValue=originalRead;
 checkList.push('Raw GATT errors include actionable Bluetooth reconnection guidance');
 const beforeNumericRpcs=requests.length,beforeNumericWrites=provisioned.length;
 const nativeNetworkError=new DOMException('GATT operation failed.','NetworkError');
 assert.equal(typeof nativeNetworkError.code,'number');
 infoChar.readValue=async()=>{throw nativeNetworkError;};
 await assert.rejects(()=>cloud.readInfo(),error=>error.code==='BLE_CONNECTION_FAILED'&&/Reconnect/.test(error.message)&&!/startsWith/.test(error.message));
 infoChar.readValue=originalRead;
 checkList.push('Native DOMException numeric codes preserve Bluetooth guidance instead of crashing the error handler');
 for(const numericCode of [0,19]){
  const numericError=Object.assign(new Error('Bluetooth connection interrupted.'),{name:'NetworkError',code:numericCode});
  infoChar.readValue=async()=>{throw numericError;};
  await assert.rejects(()=>cloud.readInfo(),error=>error.code==='BLE_CONNECTION_FAILED');
 }
 infoChar.readValue=originalRead;
 const unrelated=Object.assign(new Error('Unrelated operation failure.'),{code:500});
 infoChar.readValue=async()=>{throw unrelated;};
 await assert.rejects(()=>cloud.readInfo(),error=>error===unrelated);
 infoChar.readValue=originalRead;
 checkList.push('Zero and nonzero numeric codes are safe; unrelated errors keep their original identity');
 const originalConnect=device.gatt.connect;
 device.gatt.disconnect();
 device.gatt.connect=async()=>{throw new DOMException('Connection could not be established.','NetworkError');};
 await assert.rejects(()=>cloud.connect(bluetoothInfo.device_id),error=>error.code==='BLE_CONNECTION_FAILED'&&!/startsWith/.test(error.message));
 device.gatt.connect=originalConnect;await cloud.connect(bluetoothInfo.device_id);
 checkList.push('Native numeric connection failures remain recoverable through Connect Nearby ESP32');
 const originalWrite=writeChar.writeValueWithResponse;
 writeChar.writeValueWithResponse=async()=>{throw new DOMException('GATT write interrupted.','NetworkError');};
 await assert.rejects(()=>cloud.provision({ssid:'Campus network',pass:'fixture-network-password'}),error=>error.code==='BLE_CONNECTION_FAILED');
 writeChar.writeValueWithResponse=originalWrite;
 assert.equal(provisioned.length,beforeNumericWrites);assert.equal(requests.length,beforeNumericRpcs);
 checkList.push('Numeric provisioning errors cannot claim success or change cloud credentials');
 const originalCapture=captureChar.readValue;
 captureChar.readValue=async()=>{throw new DOMException('GATT read interrupted.','NetworkError');};
 await assert.rejects(()=>cloud.learnNearby(bluetoothInfo.device_id),error=>error.code==='BLE_CONNECTION_FAILED');
 captureChar.readValue=originalCapture;
 checkList.push('Numeric IR capture read failures display Bluetooth recovery guidance');
 hardwareStatus.last_seen=new Date(now).toISOString();
 bluetoothInfo.cloud_status='error';
 const repaired=await cloud.register({}, {ssid:'Campus network',pass:'fixture-network-password'});
 assert.equal(repaired.cloud_state.connection_status,'online');assert.equal(provisioned.at(-1).device_token,'a'.repeat(64));
 assert.equal(repaired.info.cloud_status,'verified');
 checkList.push('An already connected ESP32 with failed cloud authentication receives a fresh device credential and verifies the heartbeat');
 const loadFreshTransport=authorizedDevices=>{
  let chooserCalls=0;
  const freshRoot={...root,navigator:{bluetooth:{getDevices:async()=>authorizedDevices,requestDevice:async()=>{chooserCalls++;return device;}}}};
  const freshContext=vm.createContext({window:freshRoot,Date:TestDate,TextEncoder,TextDecoder,Uint8Array,atob,console,setTimeout:testSetTimeout,clearTimeout:testClearTimeout,AbortController});
  vm.runInContext(fs.readFileSync('public/js/hardware-cloud.js','utf8'),freshContext);
  return {transport:freshRoot.EcoTrackHardwareCloud,chooserCalls:()=>chooserCalls};
 };
 const remembered=loadFreshTransport([device]);
 assert.equal((await remembered.transport.resume()).device_id,bluetoothInfo.device_id);
 assert.equal(remembered.chooserCalls(),0);
 checkList.push('A single previously authorized ESP32 can resume after a page reload without opening the Bluetooth chooser');
 const ambiguous=loadFreshTransport([device,{name:'EcoTrack-other',gatt:device.gatt}]);
 assert.equal(await ambiguous.transport.resume(),null);
 assert.equal(ambiguous.chooserCalls(),0);
 const unavailable=loadFreshTransport([]);
 assert.equal(await unavailable.transport.resume(),null);
 await assert.rejects(()=>unavailable.transport.reconnect(bluetoothInfo.device_id),error=>error.code==='BLE_DISCONNECTED');
 const selected=loadFreshTransport([{name:'EcoTrack-other',gatt:device.gatt},device]);
 assert.equal((await selected.transport.reconnect(bluetoothInfo.device_id)).device_id,bluetoothInfo.device_id);assert.equal(selected.chooserCalls(),0);
 checkList.push('Targeted recovery selects only the exact previously authorized device; a removed pairing requires explicit selection');
 checkList.push('Multiple authorized devices or no remembered device require explicit selection instead of guessing hardware');
 let registrationLookup={requires_credentials:false,node:{id:'node-real',name:'Existing controller'},cloud_state:hardwareStatus,aircon:{id:'existing-ac'}};
 const originalRpc=sb.rpc;
 sb.rpc=async(name,args)=>{
  if(name==='ecotrack_controller_registration_status')return {data:structuredClone(registrationLookup),error:rpcError};
  if(name==='ecotrack_prepare_controller_registration'){requests.push({name,args:structuredClone(args)});return {data:{node:{id:'node-real'},device_token:'b'.repeat(64)},error:null};}
  if(name==='ecotrack_validate_controller_assignment')return {data:{valid:true},error:rpcError};
  return originalRpc(name,args);
 };
 hardwareStatus.last_seen=new Date(now).toISOString();registrationLookup.cloud_state=hardwareStatus;
 bluetoothInfo.cloud_status='verified';bluetoothInfo.error='';delete bluetoothInfo.node_id;
 const beforeReuse=provisioned.length, beforeReuseRequests=requests.length;
 assert.equal((await cloud.registrationStatus(await cloud.reconnect(bluetoothInfo.device_id))).state,'reuse');
 assert.equal(provisioned.length,beforeReuse);assert.equal(requests.length,beforeReuseRequests);
 checkList.push('Verified live registration can be reused without credential issuance or Bluetooth writes');
 registrationLookup.requires_credentials=true;assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'refresh');registrationLookup.requires_credentials=false;
 bluetoothInfo.cloud_status='unconfigured';assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'refresh');
 bluetoothInfo.cloud_status='error';bluetoothInfo.error='Cloud authentication failed. Reprovision this device.';
 assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'refresh');
 checkList.push('Deleted credentials, erased device settings and actual authentication failures request a refresh');
 bluetoothInfo.error='Supabase request failed (HTTP 503).';
 assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'waiting');
 bluetoothInfo.cloud_status='verified';bluetoothInfo.error='';hardwareStatus.last_seen=new Date(now-60000).toISOString();
 assert.equal((await cloud.registrationStatus(bluetoothInfo)).state,'waiting');
 hardwareStatus.last_seen=new Date(now).toISOString();
 checkList.push('Transient cloud errors and stale heartbeats stay verification-pending instead of rotating credentials');
 rpcError={code:'PGRST202',message:'Missing RPC'};
 await assert.rejects(()=>cloud.registrationStatus(bluetoothInfo),/supabase_controller_registration_migration.sql/);
 await assert.rejects(()=>cloud.validateAssignment(bluetoothInfo.device_id,{}),/supabase_controller_registration_migration.sql/);rpcError=null;
 checkList.push('Missing registration migration blocks operations with the exact setup instruction');
 const metadataSafe=await cloud.register({name:'must-not-overwrite'},{ssid:'Campus network',pass:'fixture-network-password'},bluetoothInfo.device_id,{preserveMetadata:true});
 assert.equal(metadataSafe.node.id,'node-real');assert.equal(provisioned.at(-1).device_token,'b'.repeat(64));
 assert.deepEqual(requests.at(-1).args,{p_device_id:bluetoothInfo.device_id});
 checkList.push('Credential recovery calls the metadata-preserving RPC and retains supported secure BLE provisioning');
 const picker=root.navigator.bluetooth.requestDevice, beforeCancelWrites=provisioned.length, beforeCancelDisconnect=disconnectCalls;
 root.navigator.bluetooth.requestDevice=async()=>{throw Object.assign(new Error('Cancelled'),{name:'NotFoundError'});};
 await assert.rejects(()=>cloud.connect(bluetoothInfo.device_id,{forcePicker:true}),/No device was selected/);
 assert.equal(disconnectCalls,beforeCancelDisconnect);assert.equal(device.gatt.connected,true);
 assert.equal((await cloud.reconnect(bluetoothInfo.device_id)).device_id,bluetoothInfo.device_id);assert.equal(provisioned.length,beforeCancelWrites);
 root.navigator.bluetooth.requestDevice=picker;
 checkList.push('Cancelling a new Bluetooth selection preserves the previous working device and credentials');
 const timeoutRpc=sb.rpc, beforeTimeoutWrites=provisioned.length, originalTimer=context.setTimeout;
 let timeoutSignal;
 context.setTimeout=(callback,ms)=>{now+=ms;queueMicrotask(callback);};
 sb.rpc=(name,args)=>name==='ecotrack_controller_registration_status'?{
   abortSignal(signal){timeoutSignal=signal;return this;},
   then(resolve){queueMicrotask(()=>resolve({data:null,error:{message:timeoutSignal.aborted?'Registration request timed out':'Unexpected live query'}}));}
 }:timeoutRpc(name,args);
 await assert.rejects(()=>cloud.registrationStatus(bluetoothInfo),/timed out/);
 assert.equal(timeoutSignal.aborted,true);assert.equal(provisioned.length,beforeTimeoutWrites);assert.equal(device.gatt.connected,true);sb.rpc=timeoutRpc;context.setTimeout=originalTimer;
 checkList.push('Timed-out registration queries abort without provisioning or disconnecting the previous device');
 fs.mkdirSync('reports/cloud-hardware',{recursive:true});
 fs.writeFileSync('reports/cloud-hardware/client-tests.json',JSON.stringify({checks:checkList,passed:checkList.length,physical_hardware_tested:false},null,2));
 console.log(`Cloud hardware client: ${checkList.length} checks passed.`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
