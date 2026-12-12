'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');

test('Windows scan preserves unknown signal/band and never calls a 5 GHz connection 2.4 GHz', async () => {
  const source = fs.readFileSync('src/main.js','utf8');
  const start = source.indexOf('const wifiNetworkMemoryCache = new Map();');
  const end = source.indexOf('\n// ===',start);
  const code = source.slice(start,end);
  let handler;
  const replies = {
    'networks mode=bssid': 'SSID 1 : Office\n Authentication : WPA2-Personal\n BSSID 1 : aa\n Signal : 78%\n Channel : 6\nSSID 2 : No signal\n BSSID 1 : bb\n Channel : 11\n',
    networks: 'SSID 1 : Name only\n',
    interfaces: 'SSID : Computer 5 GHz\n Signal : 0%\n Channel : 36\n Authentication : WPA3-Personal\n',
  };
  vm.runInNewContext(code, {
    Map, Date, process:{platform:'win32'}, runtimeResource:value=>value,
    setTimeout:callback=>queueMicrotask(callback),
    ipcMain:{handle:(name,callback)=>{assert.equal(name,'scan-wifi');handler=callback;}},
    execFile:(command,args,options,callback)=>callback(null, command==='netsh' ? replies[args.slice(2).join(' ')] : ''),
  });
  const result = await handler();
  assert.equal(result.success,true);
  const byName = Object.fromEntries(result.networks.map(network=>[network.ssid,network]));
  assert.equal(byName.Office.quality,78);
  assert.equal(byName.Office.is24Ghz,true);
  assert.equal(byName.Office.rssi,null);
  assert.equal(byName['No signal'].quality,null);
  assert.equal(byName['Name only'].quality,null);
  assert.equal(byName['Name only'].channel,null);
  assert.equal(byName['Name only'].is24Ghz,null);
  assert.equal(byName['Computer 5 GHz'].quality,0);
  assert.equal(byName['Computer 5 GHz'].is24Ghz,false);
});

for (const device of [1,2]) {
  test(`Device ${device}: same-SSID password changes and explicit Wi-Fi reconfiguration require a new association`, () => {
    const source=fs.readFileSync(`firmware/heltec_dual_ir_charge/device_${device}/device_${device}.ino`,'utf8');
    const code=source.slice(source.indexOf('  const bool reconnectWifi ='),source.indexOf('\n}\nconst char *wifiStateReason'))
      .replace('const bool','const').replace('(document["force_reconnect"] | false)','(document.force_reconnect || false)');
    assert(code.includes('WiFi.begin'));
    for (const [pass,force,expected] of [['unchanged-pass',false,false],['changed-pass',false,true],['unchanged-pass',true,true]]) {
      const calls=[];
      const context={document:{force_reconnect:force},newSSID:'Office',newPassword:pass,ssid:'Office',password:'unchanged-pass',
        WL_CONNECTED:3,WIFI_STA:1,wifiStatus:'connected',wifiStarted:0,millis:()=>100,
        closeCloudTransport:()=>calls.push('close'),
        WiFi:{status:()=>3,SSID:()=> 'Office',disconnect:()=>calls.push('disconnect'),mode(){},setSleep(){},begin:()=>calls.push('begin')}};
      // Arduino String::c_str() has no equivalent in this isolated JS fixture.
      vm.runInNewContext(code.replace(/\.c_str\(\)/g,''),context);
      assert.equal(calls.includes('disconnect'),expected);
      assert.equal(calls.includes('begin'),expected);
      assert.equal(context.wifiStatus,expected?'connecting':'connected');
      assert.equal(context.password,pass);
    }
  });
}
