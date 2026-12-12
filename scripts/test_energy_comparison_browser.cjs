'use strict';
// Production pages, production models, disposable SQLite and isolated browser storage only.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),net=require('node:net');
const {spawn}=require('node:child_process'),{chromium}=require(process.env.ECOTRACK_PLAYWRIGHT || 'playwright');
const {requestMonitoring}=require('../src/monitoring-local');
const root=path.resolve(__dirname,'..'),out=process.env.ECOTRACK_AUDIT_ARTIFACTS || path.resolve(process.env.ECOTRACK_ENERGY_COMPARISON_REPORT_DIR || path.join(root,'reports/energy-comparison')),temp=fs.mkdtempSync(path.join(os.tmpdir(),'ecotrack-future-cost-'));
const now=Date.parse('2026-10-20T07:00:00Z'),wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let backend,server,browser;
async function port(){const s=net.createServer();await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));const p=s.address().port;await new Promise(resolve=>s.close(resolve));return p;}
async function until(fn,label){for(let i=0;i<250;i++){try{if(await fn())return;}catch(_){}await wait(100);}throw Error('Timed out: '+label);}
async function main(){
 fs.mkdirSync(out,{recursive:true});const api='http://127.0.0.1:'+await port();
 backend=spawn(path.join(root,'venv/Scripts/python.exe'),['-c','from backend.app import app;from backend import monitoring;import sys;monitoring.datetime=type("FixtureDateTime",(monitoring.datetime,),{"now":classmethod(lambda cls,tz=None:cls.fromtimestamp(float(sys.argv[2])/1000,tz or monitoring.timezone.utc))});app.run(host="127.0.0.1",port=int(sys.argv[1]),use_reloader=False)',new URL(api).port,String(now)],{cwd:root,windowsHide:true,stdio:'ignore',env:{...process.env,ECOTRACK_SQLITE_DB_PATH:path.join(temp,'telemetry.db'),ECOTRACK_TELEMETRY_SYNC:'0',ECOTRACK_MONITOR_SYNC:'0'}});
 await until(async()=>(await fetch(api+'/api/monitoring/devices')).ok,'private backend');
 const adminToken=fs.readFileSync(path.join(temp,'.ecotrack-monitoring-admin.key'),'utf8').trim();
 const asset={id:'fixture-ac-one',name:'Monitoring Fixture AC',aircon_type:'Split Type'};
 const registered=(await requestMonitoring({action:'create',data:{name:'Monitoring Fixture Node',aircon_id:asset.id,location:'Fixture Building · Floor 1 · Room 1',pressure_sensor:'MPX5010DP',pressure_min_pa:0,pressure_max_pa:10000,state_source:'power_meter',expected_interval_seconds:60}},{backendUrl:api,adminToken,lookupAircon:async()=>asset})).data;
 const samples=Array.from({length:84},(_,i)=>({boot_id:'isolated-future-cost',sequence:i,observed_at:new Date(now-(83-i+(i<20?5:0))*60000).toISOString(),clock_quality:'synchronized',interval_seconds:60,outlet_temperature_c:18+i/100,differential_pressure_pa:30,ac_on:true,state_source:'power_meter',battery_voltage:3.8,rssi_dbm:-61,connection_status:'online'}));
 assert.equal((await fetch(api+'/api/monitoring/telemetry',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+registered.device_token},body:JSON.stringify({device_id:registered.id,samples})})).status,200);
 require('./helpers/recorded-energy-fixture').seedRecordedEnergyFixture({root,directory:temp,deviceId:registered.id,samples});
 const priorSamples=samples.slice(0,12).map(sample=>({...sample,boot_id:'isolated-prior-energy',observed_at:new Date(Date.parse(sample.observed_at)-86400000).toISOString()}));
 assert.equal((await fetch(api+'/api/monitoring/telemetry',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+registered.device_token},body:JSON.stringify({device_id:registered.id,samples:priorSamples})})).status,200);
 require('./helpers/recorded-energy-fixture').seedRecordedEnergyFixture({root,directory:temp,deviceId:registered.id,samples:priorSamples});

 // Verify the real cold model separately before testing the renderer's bounded requests.
 const modelStarted=performance.now(),modelResponse=await fetch(api+'/api/monitoring/energy?from=2026-10-19T16:00:00Z&to=2026-10-20T16:00:00Z'),modelReadiness=await modelResponse.json(),modelLoadMs=Math.round(performance.now()-modelStarted);
 assert.equal(modelResponse.status,200,JSON.stringify(modelReadiness));assert.equal(modelReadiness.available,true,JSON.stringify(modelReadiness));
 console.log('PASS isolated real-model readiness before browser: '+modelLoadMs+' ms');
 const publicRoot=path.join(root,'public');server=http.createServer((req,res)=>{const pathname=decodeURIComponent(new URL(req.url,'http://localhost').pathname),file=path.resolve(publicRoot,'.'+pathname);if(!file.startsWith(publicRoot+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end();return;}const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.ttf':'font/ttf'};res.writeHead(200,{'Content-Type':mime[path.extname(file)]||'application/octet-stream'});fs.createReadStream(file).pipe(res);});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const site='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 const evidence={status:'RUNNING',checks:[],runtimeErrors:[],externalRequestsSent:0,productionDatabaseAccessed:false,modelLoadMs};
 {
  const source='controller';
  const ctx=await browser.newContext({viewport:{width:1920,height:1080},timezoneId:'Asia/Singapore',acceptDownloads:true});
  await require('./helpers/browser-local-api').installLocalApiBridge(ctx,{backendUrl:api,adminToken});
  await ctx.route('**/*',route=>{const url=route.request().url();if(url.startsWith(site+'/')||url.startsWith(api+'/'))return route.continue();return route.abort();});
  await ctx.routeWebSocket(/.*/,socket=>socket.close());
  await ctx.addInitScript(({api,now,asset,registered})=>{
   const NativeDate=Date;window.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[now]));}static now(){return now;}};
   localStorage.setItem('ecoTrackTheme','dark');localStorage.setItem('ecoTrack_workspace_mode','monitoring');localStorage.setItem('ecoTrack_backend_url',api);localStorage.setItem('ecoTrack_supabase_url','https://isolated.example.invalid');localStorage.setItem('ecoTrack_supabase_anon_key','sb_publishable_isolated_fixture');localStorage.setItem('ecoTrack_tariff_rate','13.24');
   window.electron={env:{BACKEND_URL:api},invoke:async channel=>{
    if(channel==='monitoring-sync-registry')return {success:true,data:{changed:false}};
    if(channel==='scheduler-fetch-data')return {success:true,nodes:[{id:'fixture-controller',name:'Fixture Controller',device_mode:'controller',monitoring_id:registered.id}],aircons:[{...asset,controller_node_id:'fixture-controller',desired_state:{temp:24,fan:'auto',mode:'cool',swing:true,power:'on'},commanded_at:new Date(now).toISOString()}],buildings:[],floors:[],rooms:[]};
    return {success:false};
   },on(){}};
  },{api,now,asset,registered});
  const page=await ctx.newPage();page.on('pageerror',error=>evidence.runtimeErrors.push(source+': '+error.message));
  await page.goto(site+'/sensor-logs.html',{waitUntil:'domcontentloaded'});
  await page.waitForFunction(()=>document.getElementById('sensorConnection')?.textContent.startsWith('Local backend connected'));

 await page.waitForFunction(()=>window.Chart?.getChart('energyTrendChart')?.data.labels.length===83);
 assert.equal(await page.locator('.forecast-metrics article').count(),3);
 assert.equal(await page.getByRole('heading',{name:'Model coverage',exact:true}).count(),0);
 assert.equal(await page.locator('.forecast-metrics').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),3);
 const readPoints=()=>page.evaluate(()=>Chart.getChart('energyTrendChart').data.datasets[0].data);
 const kwh=await readPoints();
 const wave=await page.evaluate(()=>{
  const chart=Chart.getChart('energyTrendChart'), curve=chart.data.datasets[0];
  return [chart.config.type,curve.cubicInterpolationMode,curve.spanGaps];
 });
 assert.deepEqual(wave,['line','monotone',false]);
 assert(kwh.some(Number.isFinite) && kwh.includes(null));
 assert(Math.abs(kwh.reduce((sum,n)=>sum+(n??0),0)-modelReadiness.energy_kwh)<1e-9);
 assert(await page.locator('#energyTrendSummary [data-peak]').isVisible());
 assert.match(await page.locator('#energyTrendSummary [data-total]').innerText(),/kWh/);
 assert.equal(await page.locator('#dualAxisChart,#estimatedCostChart').count(),0);
 await page.locator('#historyChartUnit').selectOption('php');
 const pesos=await readPoints();
 assert.deepEqual(pesos,kwh.map(value=>value===null?null:value*13.24));
 assert.match(await page.locator('#energyTrendSubtitle').textContent(),/13.24/);
 await page.getByRole('button',{name:'Expand chart'}).click();
 const timeDialog=page.getByRole('dialog',{name:'Estimated cost by interval'});
 async function timeValues(count) {
  await page.waitForFunction(count=>Chart.getChart('energyTimeChart')?.data.labels.length===count,count);
  return page.evaluate(()=>Chart.getChart('energyTimeChart').data.datasets[0].data);
 }
 const hourly=await timeValues(24);
 assert(hourly.includes(null));
 assert(Math.abs(hourly.reduce((a,b)=>a+(b??0),0)-modelReadiness.energy_kwh*13.24)<1e-9);
 const firstHour=hourly.findIndex(Number.isFinite);
 const position=await page.evaluate(i=>{
  const point=Chart.getChart('energyTimeChart').getDatasetMeta(0).data[i];
  return {x:point.x,y:point.y};
 },firstHour);
 await timeDialog.locator('canvas').click({position});
 assert.deepEqual(await timeValues(24),hourly);
 assert.match(await timeDialog.locator('[data-peak]').innerText(),/₱/);
 await timeDialog.getByRole('button',{name:'Minutes',exact:true}).click();
 const minutes=await timeValues(60);
 assert.equal(await timeDialog.getByRole('button',{name:'Minutes',exact:true}).getAttribute('aria-pressed'),'true');
 assert(minutes.includes(null));
 assert(Math.abs(minutes.reduce((a,b)=>a+(b??0),0)-hourly[firstHour])<1e-9);
 const firstMinute=minutes.findIndex(Number.isFinite);
 await timeDialog.getByRole('button',{name:'Seconds',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('[data-seconds="1"]').getAttribute('aria-pressed')==='true');
 const seconds=await timeValues(60);
 assert.equal(await timeDialog.getByRole('button',{name:'Seconds',exact:true}).getAttribute('aria-pressed'),'true');
 assert(Math.abs(seconds.reduce((a,b)=>a+(b??0),0)-minutes[firstMinute])<1e-9);
 assert.match(await page.evaluate(()=>Chart.getChart('energyTimeChart').data.labels[0]),/\d{2}:\d{2}:00/);
 await timeDialog.getByRole('button',{name:'Previous',exact:true}).click();
 await timeDialog.getByText('No eligible recorded intervals in this window.').waitFor();
 assert(await timeDialog.locator('#energyTimeSummary').isHidden());
 await timeDialog.getByRole('button',{name:'Next',exact:true}).click();
 assert.deepEqual(await timeValues(60),seconds);
 await page.setViewportSize({width:390,height:780});
 assert(await timeDialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
 await timeDialog.getByRole('button',{name:'Hours',exact:true}).click();
 assert.deepEqual(await timeValues(24),hourly);
 await timeDialog.getByLabel('Go to').fill('2026-10-20T00:00');
 await timeDialog.getByRole('button',{name:'Minutes',exact:true}).click();
 await timeDialog.getByText('No eligible recorded intervals in this window.').waitFor();
 assert(await timeDialog.getByRole('button',{name:'Previous',exact:true}).isDisabled());
 await page.keyboard.press('Escape');
 assert(await page.locator('#expandEnergyChart').evaluate(el=>el===document.activeElement));
 assert.equal(await page.locator('#historyChartUnit').inputValue(),'php');
 await page.setViewportSize({width:1920,height:1080});
 const pointPosition=await page.evaluate(()=>{
  const point=Chart.getChart('energyTrendChart').getDatasetMeta(0).data[0];
  return {x:point.x,y:point.y};
 });
 await page.locator('#energyTrendChart').click({position:pointPosition});
 assert.equal(await timeDialog.count(),0);
 assert.equal((await fetch(api+'/api/monitoring/energy?from=2026-10-19T16:00:00Z&to=2026-10-20T16:00:00Z&bucket_seconds=1')).status,422);
 console.log('PASS passive charts show values automatically and hour, minute and second controls reconcile');
 const periods=await page.locator('#periodComparisonRows tr').allTextContents();
 assert.equal(periods.length,2);assert(periods.every(row=>row.includes('Oct')&&!row.includes('No eligible')));
 assert.equal(await page.locator('#periodComparisonRows td').count(),6,'Each period shows energy, covered hours and normalized rate');
 assert(await page.locator('#intervalDetails').evaluate(element=>element.open));
 await page.locator('#intervalValueRows tr').first().waitFor();
 assert.equal(await page.locator('#intervalValueRows tr').count(),73);
 await page.locator('#energyIntervalNext').click();
 await page.waitForFunction(()=>document.getElementById('energyIntervalRange').textContent==='Intervals 73–82 of 82');
 assert.equal(await page.locator('#intervalValueRows tr').count(),10);
 assert.deepEqual(await readPoints(),pesos,'The full-period graph is independent of the interval table page');
 assert(await page.locator('#energyIntervalNext').isDisabled());
 await page.locator('#energyIntervalPrevious').click();
 await page.waitForFunction(()=>document.getElementById('energyIntervalRange').textContent==='Intervals 1–72 of 82');
 assert.deepEqual(await readPoints(),pesos);
 await page.getByRole('link',{name:'Plan future use',exact:true}).click();
 assert(await page.locator('#futureCostForm').isVisible());
 assert(await page.locator('#forecastComparison').isHidden());
 await page.getByRole('link',{name:'History',exact:true}).click();
 assert(await page.locator('#forecastComparison').isVisible());
 for(const viewport of [{width:1460,height:920},{width:620,height:640}]){
  await page.setViewportSize(viewport);
  await page.locator('#openTopConsumersModalBtn').click();
  const dialog=page.locator('#sensorDialog[open]'), body=dialog.locator('.sensor-consumer-body');
  const leaders=dialog.locator('#consumerLeadersBody tr');
  await leaders.first().waitFor();
  assert.deepEqual(await leaders.locator('th').allTextContents(),['Building','Floor','Room','AC controller','Aircon type']);
  assert.equal(await leaders.nth(2).locator('strong').textContent(),'Room 1');
  assert.equal(await leaders.nth(2).locator('small').textContent(),'Fixture Building / Floor 1');
  assert.equal(await leaders.nth(3).locator('small').textContent(),'Fixture Building / Floor 1 / Room 1 · '+asset.aircon_type);
  assert.equal(await leaders.nth(4).locator('strong').textContent(),asset.aircon_type);
  assert.equal(await leaders.nth(4).locator('td').last().textContent(),'100.0%');
  await dialog.locator('.consumer-leaders-frame').screenshot({path:path.join(out,'category-summary-'+viewport.width+'.png')});
  for(const depth of [0,1,2]){
   const parent=dialog.locator('tr[data-depth="'+depth+'"] button[data-branch]').first();
   assert((await parent.textContent()).includes(asset.aircon_type));
   await parent.scrollIntoViewIfNeeded();
   await parent.focus();
   const before=await parent.evaluate(el=>el.getBoundingClientRect().top);
   if(depth===1)await parent.press('Enter');else await parent.click();
   const result=await parent.evaluate(el=>{
    const tr=el.closest('tr'),view=el.closest('.sensor-consumer-body').getBoundingClientRect();
    return {active:el===document.activeElement,top:el.getBoundingClientRect().top,
      childVisible:tr.nextElementSibling.getBoundingClientRect().bottom<=view.bottom+1,viewTop:view.top};
   });
   assert(await parent.getAttribute('aria-expanded')==='true' && result.active);
   assert(result.top>=result.viewTop-1 && result.top<=before+1 && result.childVisible);
  }
  assert((await dialog.locator('tr[data-depth="3"] .consumer-row-name').textContent()).includes(asset.aircon_type));
  const room=dialog.locator('tr[data-depth="2"] button').first();
  const scroll=await body.evaluate(el=>el.scrollTop);
  await room.press('Space');
  assert.equal(await room.getAttribute('aria-expanded'),'false');
  assert(await room.evaluate(el=>document.activeElement===el));
  assert(await body.evaluate(el=>el.scrollTop)<=scroll+1);
  await dialog.locator('#closeTopConsumersBtn').click();
 }
 // Overlapping readings from another controller must draw their own curve.
 const secondAsset={id:'fixture-ac-two',name:'Second fixture AC',aircon_type:'Window Type'};
 const second=(await requestMonitoring({action:'create',data:{name:'Second fixture controller',aircon_id:secondAsset.id,
  location:'Fixture Building · Floor 1 · Room 2',pressure_sensor:'MPX5010DP',pressure_min_pa:0,pressure_max_pa:10000,
  state_source:'power_meter',expected_interval_seconds:60}},{backendUrl:api,adminToken,lookupAircon:async()=>secondAsset})).data;
 require('./helpers/recorded-energy-fixture').seedRecordedEnergyFixture({root,directory:temp,deviceId:second.id,samples:samples.slice(0,24)});
 await page.locator('#sensorRefresh').click();
 await page.waitForFunction(()=>Chart.getChart('energyTrendChart')?.data.datasets.length===2);
 const curves=await page.evaluate(()=>Chart.getChart('energyTrendChart').data.datasets.map(curve=>({
  name:curve.label, breaks:curve.data.filter(point=>point.y===null).length,
  valid:curve.data.every(point=>Number.isFinite(point.x)&&(point.y===null||Number.isFinite(point.y)))
 })));
 assert(curves.every(curve=>curve.valid && curve.breaks===1));
 assert(curves.some(curve=>curve.name.includes(secondAsset.name)));
 assert.deepEqual(evidence.runtimeErrors,[]);
 console.log('PASS populated history, exact tariff conversion, missing intervals, covered hours, interval paging, planning navigation and stable leaderboard expansion');
 await ctx.close();
 }
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();if(server)await new Promise(resolve=>server.close(resolve));if(backend&&!backend.killed)backend.kill();});
