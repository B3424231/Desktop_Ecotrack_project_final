'use strict';
// Reuse the native Electron registration fixture with all remote requests blocked.
const fs=require('node:fs'),path=require('node:path');
const fixture=fs.readFileSync(path.join(__dirname,'test_controller_registration_render.js'),'utf8');
const setup=fixture.slice(0,fixture.indexOf(' const checks=await win.webContents.executeJavaScript('))
 .replace("reports/registration-modal","reports/registration-confirmation")
 .replace("scratch/registration-modal-electron","scratch/registration-confirmation-electron")
 .replace("scratch/registration-modal-fixture.html","scratch/registration-confirmation-fixture.html");
async function verifyConfirmation() {
  const f=fixture,get=id=>document.getElementById(id),checks=[];
  const check=(condition,message)=>{if(!condition)throw Error(message);checks.push(message);};
  const waitFor=async condition=>{const deadline=Date.now()+6000;while(!condition()){if(Date.now()>deadline)throw Error('Timed out: '+get('registrationCloudMessage').textContent);await new Promise(resolve=>setTimeout(resolve,25));}};
  const change=(id,value)=>{get(id).value=value;get(id).dispatchEvent(new Event('input',{bubbles:true}));};
  f.mode='waiting';f.node={id:'fixture-node',name:'Fixture controller'};f.device.cloud_status='connecting';
  get('openAddNodeBtn').click();await waitFor(()=>get('registrationCloudStatus').dataset.state==='waiting');
  document.querySelector('[name="registrationAssignment"][value="new"]').click();
  change('nodeFormName','Office controller');change('registrationAcName','Office AC');
  check(get('saveNodeBtn').disabled,'Save waits for real cloud confirmation after Bluetooth and Wi-Fi connect');
  check(/automatically/.test(get('registrationCloudMessage').textContent),'The pending status explains automatic confirmation');
  const initialChecks=f.statusCount;
  await waitFor(()=>f.statusCount>initialChecks);
  check(f.mode==='waiting'&&get('saveNodeBtn').disabled,'A pending reply schedules another check without falsely verifying');
  f.mode='reuse';f.device.cloud_status='verified';
  await waitFor(()=>get('registrationCloudStatus').dataset.state==='connected');
  check(!get('saveNodeBtn').disabled,'A later heartbeat enables Save without clicking Check connection again');
  check(get('nodeFormName').value==='Office controller'&&get('registrationAcName').value==='Office AC','Background confirmation preserves the completed form');
  check(f.provisionCount===0&&f.finishCount===0&&f.completeCount===0,'Background checks cannot provision or save records');
  get('saveNodeBtn').click();await waitFor(()=>get('nodeModal').classList.contains('hidden'));
  check(f.provisionCount===0&&f.finishCount===1&&f.completeCount===1,'Save completes the AC assignment once using the verified connection');
  get('openAddNodeBtn').click();await waitFor(()=>get('registrationCloudStatus').dataset.state==='connected'&&!get('nodeModal').classList.contains('hidden'));
  document.querySelectorAll('[name="registrationAssignment"]').forEach(radio=>radio.checked=false);
  change('nodeFormName','Office controller');
  check(get('saveNodeBtn').disabled&&!get('registrationSaveFeedback').hidden&&/Choose an existing AC/.test(get('registrationSaveFeedback').textContent),'A disabled Save visibly explains a missing AC assignment');
  document.querySelector('[name="registrationAssignment"][value="new"]').click();change('registrationAcName','');
  check(get('saveNodeBtn').disabled&&/AC profile name/.test(get('registrationSaveFeedback').textContent),'A missing AC profile name is explained beside Save');
  change('registrationAcName','Office AC');
  check(!get('saveNodeBtn').disabled&&get('registrationSaveFeedback').hidden,'Completing the required details clears the Save explanation');
  f.mode='waiting';get('saveNodeBtn').click();await waitFor(()=>get('registrationCloudStatus').dataset.state==='waiting');
  check(!get('repairRegistrationCloudBtn').classList.contains('hidden'),'A pending cloud connection offers explicit repair');
  get('repairRegistrationCloudBtn').click();
  check(!get('registrationCredentialsWrap').hidden&&get('saveNodeBtn').disabled&&f.provisionCount===0,'Repair exposes the current Wi-Fi password without writing settings yet');
  change('registrationWifiPassword','fixture-password');get('saveNodeBtn').click();await waitFor(()=>get('nodeModal').classList.contains('hidden'));
  check(f.provisionCount===1&&f.finishCount===2&&f.completeCount===2,'Explicit repair provisions once and closes only after confirmed registration');
  get('openAddNodeBtn').click();await waitFor(()=>get('registrationCloudStatus').dataset.state==='connected'&&!get('nodeModal').classList.contains('hidden'));

  const originalReconnect=EcoTrackHardwareCloud.reconnect;let bleChecks=0;
  EcoTrackHardwareCloud.reconnect=async(...args)=>{bleChecks++;return originalReconnect(...args);};
  f.mode='waiting';get('saveNodeBtn').click();await waitFor(()=>get('registrationCloudStatus').dataset.state==='waiting');
  const beforeStatus=f.statusCount,beforeBle=bleChecks;
  await waitFor(()=>f.statusCount>beforeStatus);
  check(bleChecks===beforeBle,'Pending Step 3 cloud checks do not read or reconnect Bluetooth');
  const originalStatus=EcoTrackHardwareCloud.registrationStatus;
  EcoTrackHardwareCloud.registrationStatus=info=>new Promise(resolve=>f.releaseCloudStatus=()=>resolve({...f.node,state:'reuse',node:f.node,info,cloud_state:{connection_status:'online'}}));
  await waitFor(()=>typeof f.releaseCloudStatus==='function');
  window.dispatchEvent(new CustomEvent('ecotrack:bluetooth-disconnected',{detail:{device_id:f.device.device_id}}));
  f.releaseCloudStatus();await new Promise(resolve=>setTimeout(resolve,30));
  check(get('registrationCloudStatus').dataset.state==='bluetooth'&&get('saveNodeBtn').disabled,'A late cloud reply cannot erase an actual Bluetooth disconnect');
  EcoTrackHardwareCloud.registrationStatus=originalStatus;f.mode='reuse';get('reconnectRegistrationBtn').click();await waitFor(()=>get('registrationCloudStatus').dataset.state==='connected');
  check(!get('saveNodeBtn').disabled,'Explicit reconnect restores the same device and keeps the completed form');
  return checks;
 }
const tail=String.raw` const checks=await win.webContents.executeJavaScript(browserScenario);
 assert.equal(errors.length,0,'Native renderer errors: '+errors.join('\n'));
 await win.webContents.executeJavaScript("document.querySelectorAll('[name=registrationAssignment]').forEach(radio=>radio.checked=false);document.getElementById('nodeForm').dispatchEvent(new Event('input',{bubbles:true}));true;");
 for(const [theme,width,height] of [['light',1120,960],['dark',1120,960],['mobile',390,844]]){
  win.setSize(width,height);
  await win.webContents.executeJavaScript("document.documentElement.classList.toggle('dark',"+(theme==='dark')+");document.querySelector('.registration-body').scrollTop=0;true;");
  await new Promise(resolve=>setTimeout(resolve,120));
  const fits=await win.webContents.executeJavaScript("(()=>{const box=document.querySelector('#nodeModal > div').getBoundingClientRect(),footer=document.querySelector('#nodeModal .registration-footer').getBoundingClientRect();return box.left>=0&&box.right<=innerWidth&&box.bottom<=innerHeight&&footer.bottom<=innerHeight&&footer.top>=0;})()");
  assert(fits,'Registration and Save action remain visible: '+theme);
  checks.push(theme+' keeps registration and Save action inside the viewport');
  fs.writeFileSync(path.join(out,'confirmation-'+theme+'.png'),(await win.webContents.capturePage()).toPNG());
 }
 fs.writeFileSync(path.join(out,'results.json'),JSON.stringify({passed:checks.length,checks,physical_hardware_tested:false},null,2));
 win.destroy();console.log('Registration confirmation browser: '+checks.length+' checks passed.');app.quit();
}
app.whenReady().then(main).catch(error=>{console.error(error);app.exit(1);});`;
new Function("require","__dirname","browserScenario",setup+tail)(require,__dirname,"("+verifyConfirmation.toString()+")()");
