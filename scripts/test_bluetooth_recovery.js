'use strict';
// Production connection lifecycle with a virtual clock and in-memory Bluetooth only.
const fs=require('node:fs'),vm=require('node:vm');
const fixture=fs.readFileSync('scripts/test_cloud_hardware_client.js','utf8');
const harness=fixture.slice(0,fixture.indexOf('async function main(){'));
const scenario=String.raw`
(async()=>{
 const timers=new Map();let timerId=0;
 context.setTimeout=(fn,ms)=>{timers.set(++timerId,{fn,when:now+ms});return timerId;};context.clearTimeout=id=>timers.delete(id);
 const flush=async()=>{for(let n=0;n<80;n++)await Promise.resolve();};
 const advance=async ms=>{const end=now+ms;for(;;){await flush();const next=[...timers].filter(([,timer])=>timer.when<=end).sort((a,b)=>a[1].when-b[1].when)[0];if(!next)break;timers.delete(next[0]);now=next[1].when;next[1].fn();}now=end;await flush();};
 const delayed=(ms,value)=>new Promise(resolve=>context.setTimeout(()=>resolve(value),ms));
 await cloud.connect();
 const normalRead=infoChar.readValue,normalConnect=device.gatt.connect,normalGet=service.getCharacteristic;
 const disconnectedBefore=disconnectCalls;
 infoChar.readValue=()=>delayed(6000,new DataView(new TextEncoder().encode(JSON.stringify(bluetoothInfo)).buffer));
 let slowRead;cloud.readInfo().then(info=>slowRead={info},error=>slowRead={error});await flush();await advance(6001);
 assert(slowRead.info,'A six-second read must complete without expiring a connected device');assert.equal(device.gatt.connected,true);assert.equal(disconnectCalls,disconnectedBefore);
 infoChar.readValue=normalRead;
 console.log('PASS a six-second info read preserves the connected device');

 const beforePicker=pickerCalls;await cloud.connect();assert.equal(pickerCalls,beforePicker,'A healthy selected device does not need another radio scan');
 console.log('PASS Connect Nearby reuses the active device without a fresh chooser');
 const idleDisconnects=disconnectCalls;await advance(120000);assert.equal(device.gatt.connected,true);assert.equal(disconnectCalls,idleDisconnects);
 console.log('PASS an idle Step 3 connection has no artificial lifetime expiry');
 let releaseInfo,readTimeout;
 infoChar.readValue=()=>new Promise(resolve=>releaseInfo=resolve);
 cloud.readInfo().catch(error=>readTimeout=error);await flush();await advance(15001);
 assert.equal(readTimeout.reason,'timeout');assert.equal(readTimeout.bluetooth_connected,true);assert.equal(device.gatt.connected,true);
 const notices=notifications.length;releaseInfo(new DataView(new TextEncoder().encode(JSON.stringify({...bluetoothInfo,device_id:'esp32s3-ffffffffffff'})).buffer));await flush();assert.equal(notifications.length,notices);
 infoChar.readValue=normalRead;assert.equal((await cloud.readInfo()).device_id,bluetoothInfo.device_id);
 console.log('PASS a late reply after a request timeout cannot replace the selected device');

 device.gatt.disconnect();
 device.gatt.connect=async()=>{await delayed(1200);await normalConnect();return {getPrimaryService:async()=>{await delayed(1200);return service;}};};
 service.getCharacteristic=async id=>{await delayed(1200);return normalGet(id);};infoChar.readValue=async()=>{await delayed(1200);return normalRead();};
 let resumed,manual;const starts=connectCalls;cloud.resume().then(info=>resumed=info);await flush();cloud.connect().then(info=>manual=info);await flush();await advance(6001);assert.equal(resumed?.device_id,bluetoothInfo.device_id);assert.equal(manual?.device_id,bluetoothInfo.device_id);assert.equal(device.gatt.connected,true);assert.equal(connectCalls,starts+1);
 device.gatt.connect=normalConnect;service.getCharacteristic=normalGet;infoChar.readValue=normalRead;
 console.log('PASS a multi-stage six-second reconnect uses one coordinated deadline');

 bluetoothInfo.capabilities.ble_ir_monitor=true;let releaseCapture,irError,queuedError;
 captureChar.readValue=()=>new Promise(resolve=>releaseCapture=resolve);
 cloud.learnNearby(bluetoothInfo.device_id).catch(error=>irError=error);await flush();
 cloud.readInfo().catch(error=>queuedError=error);await flush();await advance(15001);
 assert.equal(irError?.reason,'timeout');assert.equal(queuedError?.reason,'timeout');assert.equal(queuedError.bluetooth_connected,true);assert.equal(device.gatt.connected,true);
 releaseCapture(new DataView(new TextEncoder().encode(JSON.stringify({sequence:1,raw_count:20,protocol:'TCL112AC'})).buffer));await flush();
 assert.equal((await cloud.readInfo()).device_id,bluetoothInfo.device_id);
 console.log('PASS stalled IR and queued info reads time out without disconnecting; later requests recover');

 const eventsBefore=notifications.length;device.gatt.disconnect();
 await assert.rejects(()=>cloud.readInfo(),error=>error.code==='BLE_DISCONNECTED');assert(notifications.slice(eventsBefore).some(event=>event.type==='ecotrack:bluetooth-disconnected'));
 await cloud.reconnect(bluetoothInfo.device_id);
 console.log('PASS actual GATT disconnection still invalidates the connection');

 const uiElements=new Map(),get=id=>{if(!uiElements.has(id))uiElements.set(id,{disabled:false,textContent:'Connect Nearby device'});return uiElements.get(id);};
 let finishResume;const html=fs.readFileSync('public/nodes.html','utf8'),start=html.indexOf('      async function resumeControllerSetup(session) {'),end=html.indexOf('      async function scanForBleDevices()',start);
 const ui=vm.createContext({window:{EcoTrackHardwareCloud:{resume:()=>new Promise(resolve=>finishResume=resolve)}},document:{getElementById:get},registrationSessionVersion:1,registrationResumeRevision:0,isBleScanning:false,modal:{classList:{contains:()=>false}}});
 vm.runInContext(html.slice(start,end),ui);const background=ui.resumeControllerSetup(1);
 assert.equal(get('scanBleBtn').disabled,false,'Background reconnect cannot block manual connection');finishResume(null);await background;
 console.log('PASS automatic resume leaves the connection button usable');
 const buttons=[];
 const savedDocument={body:{append(){}},createElement(tag){const events=new Map();const item={textContent:'',children:[],append(...items){this.children.push(...items);},addEventListener:(name,fn)=>events.set(name,fn),setAttribute(){},focus(){},showModal(){},close(){events.get('close')?.();},remove(){},click(){events.get('click')?.();}};if(tag==='button')buttons.push(item);return item;}};
 let scans=0;
 const remembered={...root,document:savedDocument,navigator:{bluetooth:{getDevices:async()=>[device,{name:'EcoTrack-esp32s3-aabbccddeeff'}],requestDevice:async()=>{scans++;return device;}}}};
 const savedContext=vm.createContext({window:remembered,Date:TestDate,TextEncoder,TextDecoder,Uint8Array,atob,console,setTimeout:context.setTimeout,clearTimeout:context.clearTimeout,AbortController});
 vm.runInContext(fs.readFileSync('public/js/hardware-cloud.js','utf8'),savedContext);
 const selected=remembered.EcoTrackHardwareCloud.connect();await flush();assert.equal(scans,0);assert(buttons.some(button=>button.textContent===device.name));buttons.find(button=>button.textContent===device.name).click();assert.equal((await selected).device_id,bluetoothInfo.device_id);assert.equal(scans,0);
 await remembered.EcoTrackHardwareCloud.connect(undefined,{forcePicker:true});assert.equal(scans,1);
 console.log('PASS two remembered devices offer immediate explicit selection; a fresh radio scan remains available');
 device.gatt.disconnect();device.id='fixture-radio';const lookups=[];
 const racing={...root,document:savedDocument,navigator:{bluetooth:{getDevices:()=>new Promise(resolve=>lookups.push(resolve)),requestDevice:async()=>{throw Error('Unexpected fresh scan');}}}};
 const raceContext=vm.createContext({window:racing,Date:TestDate,TextEncoder,TextDecoder,Uint8Array,atob,console,setTimeout:context.setTimeout,clearTimeout:context.clearTimeout,AbortController});
 vm.runInContext(fs.readFileSync('public/js/hardware-cloud.js','utf8'),raceContext);
 device.gatt.connect=async()=>{await delayed(1200);return normalConnect();};
 const restored=racing.EcoTrackHardwareCloud.resume();await flush();const chosen=racing.EcoTrackHardwareCloud.connect();await flush();assert.equal(lookups.length,2);
 const raceStarts=connectCalls;lookups[0]([device]);await flush();lookups[1]([{...device,id:device.id}]);await flush();buttons.filter(button=>button.textContent===device.name).at(-1).click();await flush();await advance(1201);
 assert.equal((await restored).device_id,bluetoothInfo.device_id);assert.equal((await chosen).device_id,bluetoothInfo.device_id);assert.equal(connectCalls,raceStarts+1);device.gatt.connect=normalConnect;
 console.log('PASS clicking Connect during background recovery shares the same native connection, including fresh device handles');


})().catch(error=>{console.error(error);process.exitCode=1;});
`;
vm.runInNewContext(harness+scenario,{require,process,console,Buffer,queueMicrotask,TextEncoder,TextDecoder,Uint8Array,atob,setTimeout,clearTimeout,AbortController,structuredClone},{filename:'bluetooth-lifecycle-fixture.js'});
