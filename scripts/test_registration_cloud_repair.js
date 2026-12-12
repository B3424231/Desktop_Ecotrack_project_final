'use strict';
const fs=require('node:fs'),vm=require('node:vm');
const fixture=fs.readFileSync('scripts/test_registration_progress.js','utf8');
const harness=fixture.slice(0,fixture.indexOf('async function main(){'));
const scenario=String.raw`
(async()=>{
 function setup(){const app=harness();app.context.clearTimeout=()=>{};app.window.EcoTrackHardwareCloud.registrationStatus=async info=>({state:'waiting',node:{id:'n1'},info});vm.runInContext("registrationCheck={state:'waiting'};registrationCloudState='waiting';",app.context);return app;}
 let app=setup();await app.submit();assert.equal(app.calls.length,0,'Waiting alone cannot rotate valid credentials');
 app=setup();app.context.requestRegistrationCloudRepair();assert.equal(app.calls.length,0,'Repair selection performs no writes');
 assert.equal(app.get('registrationCloudStatus').dataset.state,'pending');assert.equal(app.get('saveNodeBtn').disabled,false);
 const saving=app.submit();await settle();assert.equal(app.calls.length,1);assert.equal(app.calls[0][3].preserveMetadata,true);assert.equal(app.completed.length,0);
 app.capture.resolve(registration());app.persisted.resolve();await saving;
 assert.equal(app.saved.length,1);assert.equal(app.completed.length,1);assert.equal(app.get('nodeModal').classList.contains('hidden'),true);
 console.log('PASS an explicit repair resends settings only on Save, preserves metadata, and requires cloud plus assignment confirmation');
 app=setup();vm.runInContext("existingWifiInfo={device_id:'"+deviceId+"',wifi_status:'connected',wifi_ssid:'Fixture network',ip_address:'10.0.0.4'};",app.context);app.get('nodeFormPassword').value='';app.context.requestRegistrationCloudRepair();
 assert.equal(app.get('registrationCredentialsWrap').hidden,false);assert.equal(app.get('saveNodeBtn').disabled,true);await app.submit();assert.equal(app.calls.length,0);
 app.get('registrationWifiPassword').value='fixture-password';app.context.updateRegistrationSave();assert.equal(app.get('saveNodeBtn').disabled,false);
 console.log('PASS connected Wi-Fi requires its current password before cloud settings can be repaired');
 app=setup();app.context.requestRegistrationCloudRepair();const failed=app.submit();await settle();app.capture.reject(Error('Cloud verification timed out'));await failed;
 assert.equal(app.completed.length,0);assert.equal(app.saved.length,0);assert.equal(app.get('nodeModal').classList.contains('hidden'),false);assert.equal(app.get('nodeFormName').value,'Receiver lab');
 console.log('PASS an unsuccessful cloud repair preserves the draft and cannot claim registration success');
 app=setup();app.context.requestRegistrationCloudRepair();app.window.EcoTrackHardwareCloud.registrationStatus=async info=>({...registration(),state:'reuse',info});app.persisted.resolve();await app.submit();assert.equal(app.calls.length,0);assert.equal(app.completed.length,1);
 console.log('PASS a recovered live connection is reused without issuing another credential');
})().catch(error=>{console.error(error);process.exitCode=1;});
`;
vm.runInNewContext(harness+scenario,{require,process,console,TextEncoder,structuredClone},{filename:'registration-cloud-repair-fixture.js'});
