'use strict';
// Native Electron renders the actual device page; BLE, Wi-Fi scans and cloud are isolated fixtures.
const fs=require('node:fs'),path=require('node:path');
const fixture=fs.readFileSync(path.join(__dirname,'test_controller_registration_render.js'),'utf8');
const setup=fixture.slice(0,fixture.indexOf(' const checks=await win.webContents.executeJavaScript('))
  .replace('reports/registration-modal','reports/device-wifi')
  .replace('scratch/registration-modal-electron','scratch/device-wifi-electron')
  .replace('scratch/registration-modal-fixture.html','scratch/device-wifi-fixture.html')
  .replace("read('public/css/device-registry.css')", "read('public/css/device-registry.css')+'</style><style>'+read('public/css/device-wifi.css')")
  .replace("'public/js/device-registry.js',", "'public/js/device-registry.js','public/js/device-wifi.js',");

async function verifyWifi() {
  const f=fixture,get=id=>document.getElementById(id),checks=[];
  const check=(ok,message)=>{if(!ok)throw Error(message);checks.push(message);};
  const waitFor=async condition=>{const deadline=Date.now()+6000;while(!condition()){if(Date.now()>deadline)throw Error('Timed out: '+get('deviceWifiStatus')?.textContent);await new Promise(resolve=>setTimeout(resolve,20));}};
  const set=(id,value)=>{get(id).value=value;get(id).dispatchEvent(new Event('input',{bubbles:true}));};
  const network='Office Wi-Fi', password='fixture-wifi-secret';
  f.mode='reuse'; f.node={id:'wifi-fixture-node',name:f.device.device_id};f.tables.nodes=[f.node];
  f.device.firmware_version='cloud-ir-device-2.26-wifi';
  EcoTrackHardwareCloud.listStatus=async()=>[{node_id:f.node.id,device_id:f.device.device_id,last_seen:new Date().toISOString(),wifi_ssid:network,ip_address:'10.0.0.4'}];
  window.electron={invoke:async channel=>{
    if(channel!=='scan-wifi')throw Error('Unexpected IPC');
    if(f.scanError)throw Error('Fixture scan unavailable');
    if(f.scanWait)return new Promise(resolve=>f.releaseScan=resolve);
    return {success:true,networks:[{ssid:network,channel:6,quality:88,security:'WPA2-Personal'},
      {ssid:network,channel:11,quality:45},{ssid:'5 GHz only',channel:36,quality:90},
      {ssid:'<img src=x onerror=alert(1)>',channel:1,quality:null,security:null}, {ssid:'Unknown band',channel:null,quality:null}]};
  }};
  const originalConnect=EcoTrackHardwareCloud.connect;
  EcoTrackHardwareCloud.connect=async id=>{
    check(id===f.device.device_id,'Bluetooth is bound to the selected hardware ID');
    if(f.connectWait)return new Promise(resolve=>f.releaseConnect=resolve);
    return originalConnect(id);
  };
  EcoTrackHardwareCloud.provision=async payload=>{
    (f.wifiPayloads||=[]).push({...payload});
    if(f.writeWait)await new Promise(resolve=>f.releaseWrite=resolve);
    if(f.writeError)throw Error('Controller rejected Wi-Fi credentials');
    return {...f.device,wifi_status:'connected',wifi_ssid:f.wrongNetwork?'Other network':payload.ssid,ip_address:'10.0.0.9'};
  };
  await EcoTrackAirconSystem.syncWithDatabase();
  await waitFor(()=>document.querySelector('#nodeTableBody .registry-more'));
  document.querySelector('#nodeTableBody .registry-more').click();get('contextMenuWifiBtn').click();
  await waitFor(()=>get('deviceWifiNetworks').querySelectorAll('button').length===2);
  check(!get('deviceWifiModal').classList.contains('hidden'),'Device menu opens a separate Wi-Fi modal');
  check(get('nodeModal').classList.contains('hidden'),'Reconfiguration does not open the registration wizard');
  check(get('deviceWifiSave').disabled,'Credentials cannot be sent before Bluetooth verification');
  check(get('deviceWifiCurrentDetail').textContent.includes('Last reported'),'Cached Wi-Fi is labelled last reported, not live');
  check(!get('deviceWifiNetworks').querySelector('img'),'Untrusted network names are rendered as text');
  check(!get('deviceWifiNetworks').textContent.includes('5 GHz only')&&!get('deviceWifiNetworks').textContent.includes('Unknown band'),'Unverified bands and 5 GHz-only networks are excluded');
  get('deviceWifiConnect').click();await waitFor(()=>!get('deviceWifiSave').disabled);
  get('deviceWifiNetworks').querySelector('button').click();
  check(get('deviceWifiSsid').value===network,'Selecting a network fills its exact SSID');
  set('deviceWifiPassword',password);get('deviceWifiPasswordToggle').click();
  check(get('deviceWifiPassword').type==='text','Password visibility toggle works');
  get('deviceWifiPasswordToggle').click();
  set('deviceWifiPassword','short');get('deviceWifiSave').click();
  check(!f.wifiPayloads?.length&&get('deviceWifiStatus').dataset.state==='error','Invalid password never reaches the hardware');
  set('deviceWifiPassword',password);f.writeWait=true;get('deviceWifiSave').click();
  await waitFor(()=>f.releaseWrite);
  get('deviceWifiForm').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
  get('deviceWifiModal').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
  check(f.wifiPayloads.length===1&&!get('deviceWifiModal').classList.contains('hidden')&&get('deviceWifiClose').disabled,'In-flight provisioning cannot be duplicated or dismissed as cancelled');
  f.releaseWrite();await waitFor(()=>get('deviceWifiStatus').dataset.state==='success');f.writeWait=false;
  check(Object.keys(f.wifiPayloads[0]).sort().join(',')==='device_id,force_reconnect,pass,ssid','Wi-Fi update never sends cloud credentials or assignment metadata');
  check(f.wifiPayloads[0].force_reconnect===true,'Update explicitly tests the new association');
  check(get('deviceWifiCurrentName').textContent===network&&get('deviceWifiCurrentDetail').textContent.includes('10.0.0.9'),'Success uses the confirmed network and IP');
  check(!get('deviceWifiPassword').value&&get('deviceWifiPassword').type==='password','Password is cleared and hidden after provisioning');
  check(!JSON.stringify(localStorage).includes(password),'Password is never stored in desktop local storage');
  check(f.finishCount===0&&f.completeCount===0&&f.tables.nodes.length===1,'Wi-Fi changes do not register or duplicate controllers');
  get('deviceWifiCancel').click();await waitFor(()=>get('deviceWifiModal').classList.contains('hidden'));
  await waitFor(()=>document.activeElement.classList.contains('registry-more'));
  check(document.activeElement.classList.contains('registry-more'),'Closing returns focus to the selected device action');

  const node=EcoTrackAirconSystem.NodeService.getNode(f.device.device_id);
  const ready=async()=>{EcoTrackDeviceWifi.open(node);get('deviceWifiConnect').click();await waitFor(()=>!get('deviceWifiSave').disabled);set('deviceWifiSsid',network);set('deviceWifiPassword',password);};
  await ready();f.writeError=true;get('deviceWifiSave').click();await waitFor(()=>!get('deviceWifiSave').disabled&&get('deviceWifiStatus').dataset.state==='error');
  check(!get('deviceWifiPassword').value&&get('deviceWifiSsid').value===network,'Failed connection clears the secret and retains the network for retry');f.writeError=false;
  set('deviceWifiPassword',password);f.wrongNetwork=true;get('deviceWifiSave').click();await waitFor(()=>!get('deviceWifiSave').disabled);
  check(get('deviceWifiStatus').dataset.state==='error','A response for a different SSID cannot report success');f.wrongNetwork=false;
  const oldRead=EcoTrackHardwareCloud.readInfo;
  EcoTrackHardwareCloud.readInfo=async()=>({...f.device,device_id:'esp32s3-ffffffffffff'});
  const before=f.wifiPayloads.length;set('deviceWifiPassword',password);get('deviceWifiSave').click();await waitFor(()=>!get('deviceWifiSave').disabled);
  check(f.wifiPayloads.length===before&&/Wrong Bluetooth/.test(get('deviceWifiStatus').textContent),'Identity is rechecked immediately before sending credentials');
  EcoTrackHardwareCloud.readInfo=oldRead;
  f.device.firmware_version='cloud-ir-device-2.25-ir-led';set('deviceWifiSsid',f.device.wifi_ssid);set('deviceWifiPassword',password);get('deviceWifiSave').click();await waitFor(()=>!get('deviceWifiSave').disabled);
  check(f.wifiPayloads.length===before&&/2.26/.test(get('deviceWifiStatus').textContent),'Older firmware cannot falsely verify a new password on its existing association');f.device.firmware_version='cloud-ir-device-2.26-wifi';
  window.dispatchEvent(new CustomEvent('ecotrack:bluetooth-disconnected',{detail:{device_id:f.device.device_id}}));
  check(get('deviceWifiSave').disabled&&/disconnected/.test(get('deviceWifiStatus').textContent),'Bluetooth loss disables writes and asks for a current check');
  EcoTrackDeviceWifi.close();f.scanError=true;EcoTrackDeviceWifi.open(node);await waitFor(()=>!get('deviceWifiScan').disabled);
  check(get('deviceWifiScanHelp').textContent.includes('manually'),'Scan failure leaves manual network entry available');f.scanError=false;
  EcoTrackDeviceWifi.close();f.connectWait=true;EcoTrackDeviceWifi.open(node);get('deviceWifiConnect').click();await waitFor(()=>f.releaseConnect);
  EcoTrackDeviceWifi.close();EcoTrackDeviceWifi.open(node);f.releaseConnect({...f.device});f.connectWait=false;await new Promise(resolve=>setTimeout(resolve,40));
  check(get('deviceWifiSave').disabled,'Late Bluetooth replies cannot authorize a reopened dialog');
  EcoTrackDeviceWifi.close();await ready();get('deviceWifiPassword').value='';
  // Screenshot state contains only isolated fixture names, never a password.
  return checks;
}
const tail=String.raw`
 const checks=await win.webContents.executeJavaScript(browserScenario);
 assert.equal(errors.length,0,'Renderer errors: '+errors.join('\n'));
 for(const [theme,width,height] of [['dark',1120,960],['light',1120,960],['mobile',390,844]]) {
  win.setSize(width,height);
  await win.webContents.executeJavaScript("document.documentElement.classList.toggle('dark',"+(theme!=='light')+");document.querySelector('.device-wifi-body').scrollTop=0;true;");
  await new Promise(resolve=>setTimeout(resolve,150));
  const layout=await win.webContents.executeJavaScript("(()=>{const c=document.querySelector('.device-wifi-card'),b=c.getBoundingClientRect(),f=c.querySelector('footer').getBoundingClientRect();return {fits:b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight,footer:f.bottom<=innerHeight,overflow:c.scrollWidth>c.clientWidth};})()");
  assert(layout.fits&&layout.footer&&!layout.overflow,'Modal overflows: '+theme);
  checks.push(theme+' modal and actions fit viewport');
  fs.writeFileSync(path.join(out,'wifi-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
 }
 fs.writeFileSync(path.join(out,'native-results.json'),JSON.stringify(checks,null,2));
 win.destroy();console.log('Wi-Fi reconfiguration: '+checks.length+' checks passed.');app.quit();
}
app.whenReady().then(main).catch(error=>{console.error(error);app.exit(1);});`;
new Function('require','__dirname','browserScenario', setup+tail)(require,__dirname,'('+verifyWifi.toString()+')()');
