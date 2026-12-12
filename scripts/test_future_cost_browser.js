'use strict';
// Production pages, production models, disposable SQLite and isolated browser storage only.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),net=require('node:net');
const {spawn}=require('node:child_process'),{chromium}=require(process.env.ECOTRACK_PLAYWRIGHT || 'playwright');
const {requestMonitoring}=require('../src/monitoring-local');
const root=path.resolve(__dirname,'..'),out=process.env.ECOTRACK_AUDIT_ARTIFACTS || path.resolve(process.env.ECOTRACK_FUTURE_COST_REPORT_DIR || path.join(root,'reports/future-cost')),temp=fs.mkdtempSync(path.join(os.tmpdir(),'ecotrack-future-cost-'));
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
 const samples=Array.from({length:24},(_,i)=>({boot_id:'isolated-future-cost',sequence:i,observed_at:new Date(now-(23-i)*60000).toISOString(),clock_quality:'synchronized',interval_seconds:60,outlet_temperature_c:18+i/100,differential_pressure_pa:30,ac_on:true,state_source:'power_meter',battery_voltage:3.8,rssi_dbm:-61,connection_status:'online'}));
 assert.equal((await fetch(api+'/api/monitoring/telemetry',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+registered.device_token},body:JSON.stringify({device_id:registered.id,samples})})).status,200);
 require('./helpers/recorded-energy-fixture').seedRecordedEnergyFixture({root,directory:temp,deviceId:registered.id,samples});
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
  assert.equal(await page.locator('#openFutureCostBtn,#futureCostDialog').count(),0,'Future Cost has no launch button or dialog');
  assert(await page.locator('#futureCostPanel').evaluate(el=>el.tagName==='SECTION'&&!el.closest('.sensor-forecast-filters')),'Planner is a dedicated page section');
  await page.screenshot({path:path.join(out,source+'-header.png')});
  assert.equal(await page.evaluate(()=>EcoTrackFutureCost.hasPlan()),false);
  assert(await page.locator('#forecastComparison').isVisible());
  await page.locator('.forecast-section-nav a[href="#futureCostPanel"]').click();
  assert(await page.locator('#futureCostForm').isVisible(),'Planner inputs are rendered immediately');
  assert.equal(await page.locator('#futureCostPanel button').filter({hasText:/Generate|Export|Close/}).count(),0);
  assert.equal(await page.locator('#futureTarget').count(),1,'Controller forecast supports planned control settings');
  assert.equal(await page.locator('#futureHours').inputValue(),'');
  assert.equal(await page.locator('#futureDevice option').count(),2,'One registered AC plus All');
  await page.locator('#futureHours').fill('8');await page.waitForFunction(()=>document.querySelectorAll('.fc-kpis').length===1 && document.getElementById('futureResult').getAttribute('aria-busy')==='false');
  const calculated=await page.evaluate(()=>EcoTrackFutureCost.capture());assert.equal(calculated.available,true,calculated.reason);assert.equal(calculated.rows.length,7);assert.equal(calculated.plannedUnitHours,56);assert.equal(calculated.deviceCount,1);
  await page.waitForFunction(()=>window.Chart?.getChart(document.getElementById('modelComparisonChart'))?.data.datasets[0].data.every(Number.isFinite));
  const comparison=await page.evaluate(()=>({values:Chart.getChart(document.getElementById('modelComparisonChart')).data.datasets[0].data,selected:Chart.getChart(document.getElementById('futureEnergyChart')).data.datasets[0].data.reduce((a,b)=>a+b,0)}));
  assert(Math.abs(comparison.selected-calculated.kwh)<1e-8);assert(Math.abs(comparison.values[0]-calculated.kwh)<1e-8);assert(new Set(comparison.values).size>1,'Distinct trained models produce their own plan totals');
  {
   const predicted=await(await fetch(api+'/api/predict-recorded-energy',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({settings:{temp:24,fan:'auto',mode:'cool',swing:true}})})).json();assert.equal(predicted.output_unit,'kWh');assert(Math.abs(calculated.kwh-predicted.kwh*56)<1e-8);assert(Math.abs(calculated.cost-calculated.kwh*13.24)<1e-8);assert.equal(calculated.reference,'Saved AC control settings');assert.equal(calculated.source,'controller');
  }
  evidence.checks.push(source+': inline production page and model integration, explicit plan hours, truthful source and exact AC count');
  for(const model of ['random_forest','xgboost','extra_trees']) {
   await page.locator('#sensorModel').selectOption(model);
   await page.waitForFunction(model=>document.getElementById('sensorApp').dataset.energyModel===model&&!document.getElementById('sensorRefresh').disabled,model);
   const energy=await(await fetch(api+'/api/monitoring/energy?from=2026-10-19T16:00:00Z&to=2026-10-20T16:00:00Z&model='+model)).json();assert.equal(energy.model,model);assert.equal(energy.available,true,energy.reason);
   await page.waitForFunction(model=>document.getElementById('futureResult').dataset.model===model&&document.getElementById('futureResult').getAttribute('aria-busy')==='false',model);
   const projection=await page.evaluate(()=>EcoTrackFutureCost.capture());assert.equal(projection.model,model);
   const total=await page.evaluate(()=>Chart.getChart(document.getElementById('energyTrendChart')).data.datasets[0].data.reduce((sum,n)=>sum+(n??0),0));assert(Math.abs(total-energy.energy_kwh)<1e-8,'Historical chart matches selected model response');
   const future=await page.evaluate(()=>Chart.getChart(document.getElementById('futureEnergyChart')).data.datasets[0].data.reduce((sum,n)=>sum+n,0));assert(Math.abs(future-projection.kwh)<1e-8,'Forecast chart matches selected model plan');
   if(model==='xgboost'){const download=page.waitForEvent('download');await page.locator('#headerExportPdfBtn').click();await(await download).saveAs(path.join(out,'xgboost-selected-model.pdf'));await page.waitForFunction(()=>!document.getElementById('headerExportPdfBtn').disabled);}
  }
  await page.waitForFunction(()=>window.Chart?.getChart(document.getElementById('modelComparisonChart'))?.data.datasets[0].data.every(Number.isFinite));
  assert.equal(await page.locator('#sensorModel option[value="extra_trees"]').innerText(),'Extra Trees');
  assert.equal(await page.evaluate(()=>Chart.getChart(document.getElementById('modelComparisonChart')).data.labels[0]),'Extra Trees');
  for(const hash of await page.locator('.forecast-section-nav a').evaluateAll(links=>links.map(link=>link.hash))) {
   await page.locator('.forecast-section-nav a[href="'+hash+'"]').click();
   await page.waitForFunction(hash=>document.querySelector('.forecast-section-nav a[aria-current="page"]')?.hash===hash,hash);
   const shell=await page.evaluate(()=>({top:document.querySelector('.forecast-shell').getBoundingClientRect().top,bottom:document.querySelector('.forecast-shell').getBoundingClientRect().bottom,outer:document.scrollingElement.scrollTop,height:innerHeight}));
   assert.equal(shell.top,0,JSON.stringify(shell));assert.equal(shell.bottom,shell.height);assert.equal(shell.outer,0,'Section navigation must not scroll the outer document');
  }
  await page.locator('.forecast-section-nav a[href="#futureCostPanel"]').click();
  await page.locator('.fc-daily > summary').click();
  await page.locator('.fc-model-comparison > summary').click();
  const help=page.locator('.chart-info summary:visible');assert.equal(await help.count(),3);
  for(let i=0;i<await help.count();i++){
   await help.nth(i).click();assert(await help.nth(i).evaluate(el=>el.parentElement.open));
   await page.waitForFunction(()=>{const body=document.querySelector('.chart-info[open] .chart-info-body');if(!body)return false;const b=body.getBoundingClientRect();return b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight;});
   assert.equal(await page.locator('.chart-info[open]').count(),1);
   assert((await help.nth(i).evaluate(el=>el.parentElement.querySelector('p').textContent)).split(/\s+/).length<45,'Chart help stays concise');
   await page.keyboard.press('Escape');assert(await help.nth(i).evaluate(el=>!el.parentElement.open&&document.activeElement===el));
  }
  assert.equal(await page.locator('.forecast-method-note').count(),0,'Requested explanatory banner removed');
  await page.locator('#futureEnergyChart').scrollIntoViewIfNeeded();
  const point=await page.locator('#futureEnergyChart').evaluate(el=>{const b=el.getBoundingClientRect(),p=Chart.getChart(el).getDatasetMeta(0).data[0].getCenterPoint();return{x:b.x+p.x,y:b.y+p.y};});await page.mouse.move(point.x,point.y);await page.waitForFunction(()=>Chart.getChart(document.getElementById('futureEnergyChart')).tooltip.opacity>0);
  evidence.checks.push('Three selected models drive historical and future chart values; visible chart help, Escape/focus, removed banner, and chart hover tooltip');
  await page.evaluate(()=>{const label=document.createElement('div');label.textContent='UI VERIFICATION · ISOLATED TEST DATA';label.style.cssText='position:fixed;right:14px;bottom:12px;z-index:12000;padding:7px 11px;background:#064e3b;color:white;font:10px Segoe UI,sans-serif;border-radius:6px;pointer-events:none';document.body.append(label);});
  evidence.layouts=[];
  for(const theme of ['dark','light'])for(const width of [1920,1600,1460,1280,1024,768,390]){
   await page.setViewportSize({width,height:1000});await page.evaluate(theme=>document.documentElement.classList.toggle('dark',theme==='dark'),theme);
   await page.locator('#historyFilters').evaluate(el=>el.open=true);
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   const layout=await page.evaluate(()=>{
    const panel=document.getElementById('futureCostPanel'),header=document.querySelector('.sensor-forecast-header'),content=document.querySelector('.sensor-content');
    const controls=[...document.querySelectorAll('.sensor-forecast-filters > :not(.sensor-forecast-meta),.fc-form input,.fc-form select:not(.eco-native-select),.fc-periods button')].filter(el=>getComputedStyle(el).visibility!=='hidden').map(el=>{const b=el.getBoundingClientRect();return{left:b.left,right:b.right,top:b.top,bottom:b.bottom};});
    const ids=[...document.querySelectorAll('[id]')].map(el=>el.id);
    const heights=[...document.querySelectorAll('.sensor-forecast-filters button.eco-select-trigger,.sensor-forecast-filters input[type="date"],.sensor-forecast-filters .sensor-time-bound,.sensor-forecast-periods')].map(el=>({id:el.dataset.selectId||el.id||el.className,height:el.getBoundingClientRect().height}));
    const fields=[...document.querySelectorAll('.sensor-forecast-filters>:not(.sensor-forecast-meta)')].map(el=>el.getBoundingClientRect());
    const overlap=fields.some((a,i)=>fields.slice(i+1).some(b=>Math.min(a.right,b.right)-Math.max(a.left,b.left)>1&&Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top)>1));
    const aligned=document.querySelectorAll('#energyTrendChart').length===1;
    const shell=document.querySelector('.forecast-shell').getBoundingClientRect(),picker=document.querySelector('.forecast-model-picker').getBoundingClientRect();
    const action=[...document.querySelectorAll('.sensor-forecast-actions>.sensor-button')].map(el=>el.getBoundingClientRect()).find(b=>Math.abs(b.top-picker.top)<5);
    const modelAligned=picker.height>=38&&(!action||Math.abs(picker.bottom-action.bottom)<2);
    return{panel:panel.scrollWidth<=panel.clientWidth+1,header:header.scrollWidth<=header.clientWidth+1,content:content.scrollWidth<=content.clientWidth+1,page:document.documentElement.scrollWidth<=innerWidth+1,inside:controls.every(b=>b.left>=0&&b.right<=innerWidth+1),duplicates:ids.filter((id,i)=>ids.indexOf(id)!==i),heights,overlap,aligned,modelAligned,fullHeight:Math.abs(shell.bottom-innerHeight)<2&&Math.abs(shell.top)<2&&document.scrollingElement.scrollTop===0};
   });
   evidence.layouts.push({theme,width,...layout});assert(layout.panel&&layout.header&&layout.content&&layout.page&&layout.inside&&!layout.overlap&&layout.aligned&&layout.modelAligned&&layout.fullHeight,JSON.stringify(evidence.layouts.at(-1)));assert.deepEqual(layout.duplicates,[]);assert(layout.heights.every(item=>Math.abs(item.height-40)<1),JSON.stringify(layout.heights));
   await page.evaluate(()=>{document.activeElement?.blur();document.querySelector('.sensor-content').scrollTo({top:0,behavior:'instant'});document.querySelector('.sensor-main').scrollTo({top:0,behavior:'instant'});});
   await page.screenshot({path:path.join(out,source+'-page-'+width+'-'+theme+'.png')});
   if([1920,390].includes(width)) {
    for(const hash of ['#forecastOverview','#futureCostPanel']) {
     await page.locator('.forecast-section-nav a[href="'+hash+'"]').click();
     assert.equal(await page.locator('.forecast-section-nav a[aria-current="page"]').getAttribute('href'),hash);
    }
   }
   await page.locator('#futureCostPanel').scrollIntoViewIfNeeded();
   await page.screenshot({path:path.join(out,source+'-planner-'+width+'-'+theme+'.png')});
  }
  await page.setViewportSize({width:1600,height:1550});
  for(const theme of ['dark','light']) {
   await page.evaluate(theme=>{document.documentElement.classList.toggle('dark',theme==='dark');window.dispatchEvent(new Event('theme:changed'));document.activeElement?.blur();document.querySelector('.sensor-content').scrollTo({top:0,behavior:'instant'});document.querySelector('.sensor-main').scrollTo({top:0,behavior:'instant'});},theme);
   await page.waitForFunction(()=>!document.getElementById('sensorRefresh').disabled&&document.getElementById('futureResult').getAttribute('aria-busy')==='false');
   await page.waitForTimeout(350);
   await page.screenshot({path:path.join(out,'inline-forecast-preview-'+theme+'.png')});
   await page.locator('.forecast-section-nav a[href="#forecastOverview"]').click();await page.locator('#forecastComparison').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(out,'cost-charts-aligned-'+theme+'.png')});
   await page.locator('.forecast-section-nav a[href="#futureCostPanel"]').click();await page.locator('.fc-model-comparison').evaluate(el=>el.open=true);await page.locator('#modelComparisonChart').scrollIntoViewIfNeeded();await page.screenshot({path:path.join(out,'model-comparison-'+theme+'.png')});
  }
  await page.setViewportSize({width:1920,height:1080});await page.evaluate(()=>document.documentElement.classList.add('dark'));
  await page.keyboard.press('Escape');assert.equal(await page.locator('#futureCostPanel').count(),1,'Planner remains on the page');
  const file=page.waitForEvent('download');await page.locator('#headerExportPdfBtn').click();await(await file).saveAs(path.join(out,source+'-future.pdf'));
  await page.waitForFunction(()=>!document.getElementById('headerExportPdfBtn').disabled);
  const excel=page.waitForEvent('download');await page.locator('#headerExportExcelBtn').click();await(await excel).saveAs(path.join(out,source+'-history.xlsx'));
  await page.waitForFunction(()=>!document.getElementById('headerExportPdfBtn').disabled);
  evidence.checks.push(source+': 14 dark/light viewport checks, inline layout, header PDF and combined AC Excel downloads');
  // A planned controller estimate must remain available when the historical selection is empty.
  await page.locator('#sensorFrom').fill('2026-01-01');await page.locator('#sensorFrom').dispatchEvent('change');
  await page.waitForFunction(()=>!document.getElementById('sensorRefresh').disabled && document.getElementById('sensorPageInfo').textContent==='No readings');
  await page.locator('[data-fc-period="month"]').click();await page.waitForFunction(()=>document.querySelectorAll('.fc-kpis').length===1 && document.getElementById('futureResult').getAttribute('aria-busy')==='false');
  const empty=await page.evaluate(()=>EcoTrackFutureCost.capture());assert.equal(empty.rows.length,30);
  assert.equal(empty.available,true,'Saved controller settings do not require historical model coverage');
  assert(empty.kwh>0);assert.equal(empty.cost,empty.kwh*13.24);
  const second=page.waitForEvent('download');await page.locator('#headerExportPdfBtn').click();await(await second).saveAs(path.join(out,source+'-empty-history-future.pdf'));
  evidence.checks.push(source+': next-calendar-month daily breakdown; empty-history controller forecast and PDF remain available');
  // A changed or removed tariff updates the visible plan without inventing a cost.
  await page.evaluate(()=>{localStorage.removeItem('ecoTrack_tariff_rate');window.dispatchEvent(new Event('theme:changed'));});
  await page.waitForFunction(()=>document.querySelector('.fc-kpis section:nth-child(2) strong')?.textContent==='—'&&document.getElementById('futureResult').getAttribute('aria-busy')==='false');
  assert.match(await page.locator('#futureTariff').innerText(),/Set tariff/);
  assert.equal((await page.evaluate(()=>EcoTrackFutureCost.capture())).cost,null);
  await page.evaluate(()=>{localStorage.setItem('ecoTrack_tariff_rate','0');window.dispatchEvent(new Event('theme:changed'));});
  await page.waitForFunction(()=>document.querySelector('.fc-kpis section:nth-child(2) strong')?.textContent==='₱0.00');
  assert.equal((await page.evaluate(()=>EcoTrackFutureCost.capture())).cost,0);
  await page.locator('#futureReset').click();
  assert.equal(await page.locator('#futureHours').inputValue(),'');assert.equal(await page.evaluate(()=>EcoTrackFutureCost.hasPlan()),false);
  await page.locator('#sensorRefresh').click();await page.waitForFunction(()=>!document.getElementById('sensorRefresh').disabled);
  assert.equal(await page.evaluate(()=>EcoTrackFutureCost.hasPlan()),false,'A refresh preserves the empty reset state');
  evidence.checks.push(source+': immediate missing/zero tariff updates, reset and passive refresh without fabricated plans');
  await ctx.close();
 }
 await require('./test_future_cost_interactions')(browser);
 evidence.checks.push('Inline interactions: presets/custom dates, weekdays, unit selector, tariff changes, invalid hours, removed devices, stale export rejection, reset and late replies');
 const actualCount=await(await fetch(api+'/api/monitoring/telemetry?from=2026-10-19T16:00:00Z&to=2026-10-20T16:00:00Z')).json();assert.equal(actualCount.total,24,'Projection must not write future observations');
 assert.deepEqual(evidence.runtimeErrors,[]);evidence.status='PASS';fs.writeFileSync(path.join(out,'browser-verification.json'),JSON.stringify(evidence,null,2));evidence.checks.forEach(check=>console.log('PASS '+check));
}
main().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{await browser?.close();server?.close();backend?.kill();});
