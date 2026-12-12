'use strict';
// Actual desktop exporters, isolated data and bundled PDF/Excel libraries; no live services.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const {chromium}=require(process.env.ECOTRACK_PLAYWRIGHT||'playwright');
const root=path.resolve(process.env.ECOTRACK_APP_ROOT||path.join(__dirname,'..')),out=process.env.ECOTRACK_AUDIT_ARTIFACTS || path.resolve(process.env.ECOTRACK_AUDIT_ARTIFACTS||process.env.ECOTRACK_REPORT_FORMAT_DIR||path.join(root,'reports/workspace-modes/report-format'));
(async()=>{
 fs.mkdirSync(out,{recursive:true});const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
 try{
  const page=await browser.newPage({timezoneId:'Asia/Singapore'}),networkAttempts=[],pageErrors=[];page.on('pageerror',error=>pageErrors.push(error.message));
  await page.route('**/*',route=>{networkAttempts.push(route.request().url());return route.abort();});await page.setContent('<!doctype html><title>Current report layout checks</title>');
  for(const file of ['vendor/jspdf.umd.min.js','vendor/jspdf.plugin.autotable.min.js','vendor/exceljs.min.js','js/future-cost.js','js/report-rules.js','js/airflow-pressure.js','js/aircon-state.js','js/sensor-reports.js'])await page.addScriptTag({path:path.join(root,'public',file)});
  await page.evaluate(()=>{
   window.reportFixture={period:'daily',date:'2026-10-19',time:'All times',scope:'Fixture AC devices',rate:13.24,provider:'Fixture Utility',generated:new Date('2026-10-19T07:00:00Z'),
    headings:['Timestamp (UTC+08:00)','AC Controller Name','Building','Floor','Room','Attached Aircon Type','AC State','Temperature (°C)','Airflow Indicator (RPM)','Battery (V)','RSSI (dBm)','Recorded Status'],
    rows:Array.from({length:4},(_,i)=>({id:'reading-'+i,node_id:'sensor-one',sensor_name:'Monitoring Fixture',location:'Building · Floor · Room',aircon_type:'Window Type',observed_at:new Date(Date.parse('2026-10-19T00:00:00Z')+[0,60,120,1200][i]*1000).toISOString(),outlet_temperature_c:[18,19,null,21][i],target_temperature_c:[24,25,null,26][i],rotation_rpm:[0,null,30,40][i],battery_voltage:[3.7,0,null,3.6][i],rssi_dbm:[-61,-60,null,-62][i],ac_on:[true,false,null,true][i],control_snapshot:i===3?null:{configured_state:{mode:'cool',power:i===0?'off':'on'}},interval_seconds:60,connection_status:'offline'})),
    stats:{sample_count:4,temperature_avg:58/3,target_temperature_avg:25,rotation_avg:70/3,confirmed_state_count:2,confirmed_unit_hours:1/60,observed_unit_hours:2/60},
    energy:{available:true,energy_kwh:.25,estimated_unit_hours:1/60,devices:[{node_id:'sensor-one',energy_kwh:.25,estimated_seconds:60}],points:[{observed_at:'2026-10-19T00:00:00Z',energy_kwh:.25},{observed_at:'2026-10-19T00:01:00Z',energy_kwh:null},{observed_at:'2026-10-19T00:20:00Z',energy_kwh:0}]},
    devices:[{id:'sensor-one',device_id:'AC-esp32s3-9cd20604a7ac',aircon_name:'matrix',name:'ROOM 1 AIRCON DEVICE',created_at:'2026-10-01T00:00:00Z',sensor_config:{airflow_reference:{rpm:100}}}]};
   window.valuesFor=rows=>rows.map(row=>[row.observed_at,row.sensor_name,'Building','Floor','Room',row.aircon_type,row.ac_on===true?'Confirmed ON':row.ac_on===false?'Confirmed OFF':'Not reported',row.target_temperature_c??'Unavailable',row.rotation_rpm??'Unavailable',row.battery_voltage??'Unavailable',row.rssi_dbm??'Unavailable',row.connection_status]);
   reportFixture.values=valuesFor(reportFixture.rows);
   reportFixture.ruleAudit={available:true,rules:[],rooms:[],ruleRanking:[],events:[
    {id:'saved-setpoint',time:'2026-10-19T00:01:00Z',device:'Fixture AC',nodeId:'sensor-one',location:'Building / Floor / Room',
     ruleId:'rule-1',type:'temperature',condition:'Unavailable',value:27,unit:'°C',recordedValue:'27°C',message:'IR setpoint above 24°C (was 27°C). Environmental threshold exceeded'},
    {id:'missing-setpoint',time:'2026-10-19T00:02:00Z',device:'Fixture AC',nodeId:'sensor-one',location:'Building / Floor / Room',
     ruleId:'rule-1',type:'temperature',condition:'Unavailable',value:null,unit:'Unavailable',recordedValue:'Unavailable',message:'Saved temperature violation'}
   ]};
  });
  const cases=['selected','reassigned-ac','empty','zero-tariff','missing-tariff','zero-energy','missing-energy','weekly-scope','three-devices','many-devices','duplicate-names','long-labels','changed-location','invalid-quality','with-ac-plan','with-missing-ac-plan','percent-reference','missing-reference','blower-fan-speed','missing-power-and-rssi'],checks=[];
  for(const scenario of cases){
   await page.evaluate(async scenario=>{
    window.currentReport={...reportFixture};
    currentReport.controllerData={name:'FOREIGN_CONTROLLER_SENTINEL',energy_kwh:876543.21,target_c:47};
    currentReport.devices=reportFixture.devices.map(device=>({...device,controller_name:'FOREIGN_CONTROLLER_SENTINEL',controller_energy_kwh:876543.21}));
    if(scenario==='reassigned-ac'){
     currentReport.rows=reportFixture.rows.map((row,index)=>({...row,aircon_id:index<2?'old-ac':'new-ac',aircon_name:index<2?'Old AC':'New AC'}));currentReport.values=valuesFor(currentReport.rows);
     currentReport.energy={...reportFixture.energy,energy_kwh:.5,estimated_unit_hours:2/60,devices:[
      {node_id:'sensor-one',aircon_id:'old-ac',aircon_name:'Old AC',energy_kwh:.2,estimated_seconds:30},
      {node_id:'sensor-one',aircon_id:'new-ac',aircon_name:'New AC',energy_kwh:.3,estimated_seconds:90}]};
    }
    if(scenario==='changed-location'){currentReport.rows=reportFixture.rows.map((row,index)=>({...row,location:index===0?'Original Building · Floor 1 · Original Room':'New Building · Floor 2 · New Room'}));currentReport.values=valuesFor(currentReport.rows);}
    if(scenario==='invalid-quality'){currentReport.rows=reportFixture.rows.map((row,index)=>index===0?{...row,outlet_temperature_c:9999.99,temperature_quality:'fault',rotation_rpm:9999.99,rotation_quality:'fault'}:row);currentReport.values=valuesFor(currentReport.rows);}
    if(scenario.startsWith('with-'))currentReport.futureCost=await EcoTrackFutureCost.calculate({from:'2026-10-20',to:'2026-10-26',hours:8,days:'everyday'},{source:'sensor',scope:'Selected Fixture AC',tariff:13.24,reference:'Selected AC history',devices:[{id:'sensor-one',name:'Fixture AC',referenceKwh:scenario==='with-ac-plan'?.25:null,referenceSeconds:60}]},{now:Date.parse('2026-10-19T07:00:00Z')});
    if(['percent-reference','missing-reference'].includes(scenario)){
     currentReport.rows=[{...reportFixture.rows[0],rotation_rpm:600}];currentReport.values=valuesFor(currentReport.rows);
     currentReport.devices=reportFixture.devices.map(device=>({...device,sensor_config:scenario==='percent-reference'?{airflow_reference:{rpm:1200}}:null}));
    }
    if(scenario==='blower-fan-speed'){
     currentReport.headings=[...reportFixture.headings];currentReport.headings[8]='Blower Fan Speed';
     currentReport.values=reportFixture.values.map((cells,index)=>cells.map((value,column)=>column===8?['AUTO','LOW','MEDIUM','HIGH'][index]:value));
    }
    if(scenario==='missing-power-and-rssi'){
     currentReport.rows=reportFixture.rows.map(row=>({...row,rssi_dbm:null,control_snapshot:{configured_state:{mode:'cool'}}}));
     currentReport.values=valuesFor(currentReport.rows);
    }
    if(scenario==='empty')Object.assign(currentReport,{rows:[],values:[],stats:{sample_count:0,confirmed_state_count:0},energy:{available:false,points:[],devices:[]}});
    if(scenario==='zero-tariff')currentReport.rate=0;if(scenario==='missing-tariff')currentReport.rate=null;
    if(scenario==='zero-energy')currentReport.energy={...reportFixture.energy,energy_kwh:0,devices:[{node_id:'sensor-one',energy_kwh:0,estimated_seconds:60}],points:reportFixture.energy.points.map(point=>({...point,energy_kwh:point.energy_kwh===null?null:0}))};
    if(scenario==='missing-energy')currentReport.energy={available:false,reason:'Eligible continuous temperature history is unavailable.',devices:[],points:[]};
    if(scenario==='weekly-scope')Object.assign(currentReport,{period:'weekly',date:'2026-10-19 to 2026-10-25',time:'09:00 to 17:00',scope:'Selected Fixture AC'});
    if(['many-devices','duplicate-names','three-devices'].includes(scenario)){
     const count=scenario==='many-devices'?18:scenario==='three-devices'?3:2;
     currentReport.rows=Array.from({length:count},(_,index)=>reportFixture.rows.map(row=>({...row,id:row.id+'-'+index,node_id:'sensor-'+index,sensor_name:scenario==='duplicate-names'?'Same Device Name':scenario==='three-devices'?'Room AC '+index:'AC '+index+' with a long registered name and full measurement history',location:'Building '+index+' · Floor '+index+' · Room '+index}))).flat();
     currentReport.values=valuesFor(currentReport.rows);currentReport.devices=Array.from({length:count},(_,i)=>({id:'sensor-'+i,device_id:'AC-full-device-'+i,aircon_name:scenario==='duplicate-names'?'Same Device Name':scenario==='three-devices'?'Room AC '+i:'AC '+i+' with a long registered name and full measurement history'}));
     currentReport.energy={...reportFixture.energy,energy_kwh:.25*count,estimated_unit_hours:count/60,devices:Array.from({length:count},(_,i)=>({node_id:'sensor-'+i,energy_kwh:.25,estimated_seconds:60})),points:reportFixture.energy.points.map(point=>({...point,energy_kwh:point.energy_kwh===null?null:point.energy_kwh*count}))};
    }
    if(scenario==='long-labels'){
     currentReport.scope='All registered air conditioners in the administration and academic building - selected daily observation period';
     currentReport.provider='Utility provider with a complete legal name and regional service designation';
     currentReport.devices=[{id:'sensor-one',device_id:'AC-esp32s3-9cd20604a7ac',aircon_name:'Conference Room Air Conditioner with a long saved registered equipment name'}];
     currentReport.rows=reportFixture.rows.map(row=>({...row,location:'Long Academic Building Name · Third Floor With A Long Name · Faculty Conference Room With Full Location Details'}));
    }
   },scenario);
   const pdf=await page.evaluate(()=>Array.from(new Uint8Array(EcoTrackSensorReports.pdf(currentReport).output('arraybuffer'))));fs.writeFileSync(path.join(out,'sensor-'+scenario+'.pdf'),Buffer.from(pdf));
   const xlsx=await page.evaluate(async()=>Array.from(new Uint8Array(await EcoTrackSensorReports.excel(currentReport).xlsx.writeBuffer())));fs.writeFileSync(path.join(out,'sensor-'+scenario+'.xlsx'),Buffer.from(xlsx));
   const inspected=await page.evaluate(async()=>{
    const book=new ExcelJS.Workbook();await book.xlsx.load(await EcoTrackSensorReports.excel(currentReport).xlsx.writeBuffer());const summary=book.getWorksheet('AC Controller Analysis'),logs=book.getWorksheet('AC Controller Telemetry Logs');
    if(!summary || !logs) throw new Error('Expected AC Controller Analysis and AC Controller Telemetry Logs. Found: '+book.worksheets.map(sheet=>sheet.name).join(', '));
    const columns=sheet=>sheet.getRow(sheet===summary?7:4).values;
    const value=(sheet,header,row)=>{const index=columns(sheet).indexOf(header);return index>0?sheet.getCell(row,index).value:null;};
    let totalEnergy=0,totalCost=0;summary.eachRow((row,index)=>{if(index<8)return;const energy=value(summary,'Energy (kWh)',index),cost=value(summary,'Cost (PHP)',index);if(typeof energy==='number')totalEnergy+=energy;if(typeof cost?.result==='number')totalCost+=cost.result;});
    return {sheets:book.worksheets.map(s=>s.name),energy:value(summary,'Energy (kWh)',8),cost:value(summary,'Cost (PHP)',8),totalEnergy,totalCost,preciseHours:value(summary,'Model coverage (h)',8),columns:logs.columnCount,rows:logs.rowCount,rawHeadings:columns(logs).slice(1),analysisHeadings:columns(summary).slice(1),name:value(summary,'AC Controller Name',8),fan:value(logs,'Blower Fan Speed',5),rssi:value(logs,'RSSI (dBm)',6),missingTemp:value(logs,'Temperature (°C)',7),loggedMode:value(logs,'AC State',7),missingMode:value(logs,'AC State',8),acOn:value(summary,'AC ON',8),acOff:value(summary,'AC OFF',8),scope:summary.getCell('A3').value,filter:logs.autoFilter,freeze:logs.views?.[0]};
   });
   assert.deepEqual(inspected.sheets,['AC Controller Analysis','Energy Intervals','Rule Violations','Rule Settings',...(scenario.startsWith('with-')?['Future Plan']:[]),'AC Controller Telemetry Logs',...(scenario==='reassigned-ac'?['Historical AC Allocation']:[])]);
   if(scenario==='reassigned-ac'){
    assert.equal(inspected.energy,.5);assert.equal(inspected.cost.result,6.62);assert.equal(inspected.preciseHours,2/60);
    const allocation=await page.evaluate(()=>{const sheet=EcoTrackSensorReports.excel(currentReport).getWorksheet('Historical AC Allocation');return [8,9].map(index=>({ac:sheet.getCell(index,1).value,kwh:sheet.getCell(index,3).value,cost:sheet.getCell(index,4).value}));});
    assert.deepEqual(allocation.map(row=>row.ac),['Old AC','New AC']);assert.deepEqual(allocation.map(row=>row.kwh),[.2,.3]);
    assert(Math.abs(allocation[0].cost.result-2.648)<1e-10);assert(Math.abs(allocation[1].cost.result-3.972)<1e-10);
   }
   if(scenario==='empty')assert.equal(inspected.columns,1);
   else {
    assert.equal(inspected.columns,scenario==='blower-fan-speed'?11:scenario==='missing-power-and-rssi'?9:10);
    assert.equal(inspected.freeze.ySplit,4);assert.equal(inspected.freeze.xSplit,2);
   }
   if(scenario==='missing-power-and-rssi'){
    assert(!inspected.rawHeadings.includes('RSSI (dBm)'));
    assert(!inspected.analysisHeadings.includes('AC ON')&&!inspected.analysisHeadings.includes('AC OFF'));
   }
   if(scenario==='blower-fan-speed')assert.equal(inspected.fan,'AUTO');
   if(scenario==='selected'){
    assert.equal(inspected.name,'ROOM 1 AIRCON DEVICE');assert.equal(inspected.energy,.25);
    assert.equal(inspected.cost.result,3.31);assert.equal(inspected.preciseHours,1/60);assert.equal(inspected.rssi,-60);
    assert.equal(inspected.missingTemp,null);assert.equal(inspected.loggedMode,'COOL');assert.equal(inspected.missingMode,null);
    assert.equal(inspected.acOn,2);assert.equal(inspected.acOff,1);assert.equal(inspected.rows,8);
   }
   if(['empty','missing-energy'].includes(scenario)){assert.equal(inspected.energy,null);assert.equal(inspected.cost,null);}
   if(['zero-tariff','zero-energy'].includes(scenario))assert.equal(inspected.cost.formula,'D8*$B$4');
   if(scenario==='missing-tariff')assert.equal(inspected.cost,null);
   if(scenario==='weekly-scope')assert.match(inspected.scope,/2026-10-19 to 2026-10-25.*Selected Fixture AC.*09:00 to 17:00/);
   if(scenario==='many-devices'){assert.equal(inspected.rows,76);assert.equal(inspected.totalEnergy,4.5);assert(Math.abs(inspected.totalCost-59.58)<1e-8);}
   if(scenario==='duplicate-names'){assert.equal(inspected.rows,12);assert.equal(inspected.totalEnergy,.5);}
   checks.push({scenario,status:'PASS',...inspected});
  }
  const rejected=await page.evaluate(()=>{const failures=[];for(const method of ['pdf','excel'])for(const change of [{futureCost:{source:'invalid-source',kwh:876543.21}},{energy:{workspace:'controller',available:true,energy_kwh:876543.21}}]){try{EcoTrackSensorReports[method]({...reportFixture,...change});failures.push(method);}catch(error){if(!/require AC monitoring data/.test(error.message))failures.push(error.message);}}return failures;});assert.deepEqual(rejected,[]);
  const python=process.env.ECOTRACK_PYTHON||'C:/Users/reygay/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe';
  execFileSync(python,['-c',`from pathlib import Path
from openpyxl import load_workbook
from pypdf import PdfReader
import pdfplumber
import sys,json
folder=Path(sys.argv[1]);result=[]
for name in ['zero-tariff','zero-energy']:
 book=load_workbook(folder/('sensor-'+name+'.xlsx'),data_only=True)
 assert book['AC Controller Analysis']['E8'].value==0,name
book=load_workbook(folder/'sensor-selected.xlsx',data_only=True)
assert book['AC Controller Telemetry Logs']['A5'].value.hour==8
assert book['AC Controller Analysis']['F8'].value==1/60
assert book['AC Controller Telemetry Logs']['I5'].value==-61
assert book['AC Controller Telemetry Logs']['I6'].value==-60
for file in folder.glob('sensor-*.pdf'):
 reader=PdfReader(file);text=' '.join(page.extract_text() or '' for page in reader.pages)
 assert all(title in text for title in ['AC Energy Report','AC controller comparison','Recorded measurements','AC target setpoint (C)']),file
 assert all(title in text for title in ['AC Controller Directory','Initial & Final AC Readings','AC Measurement Aggregation','Energy Consumption Ranking','Energy and Cost by Interval','AC Energy & Utility Cost Analytics','Recorded AC Settings and Connectivity','AC Predictive Analytics and Executive Summary']),file
 assert all(title not in text for title in ['FOREIGN_CONTROLLER_SENTINEL','876,543.21','Target Temperature','Airflow Indicator','RPM','Battery (V)']),file
 assert 'Recorded AC energy estimate' in text,file
 assert all(name not in text for name in ['Histogram Gradient Boosting','Random Forest','XGBoost']),file
 assert 'AC Energy Forecast Report' in (reader.pages[0].extract_text() or ''),file
 assert all(label in (reader.pages[0].extract_text() or '') for label in ['MONITORING REPORT','Selected AC scope','Observation period','Generated']),file
 assert 'AC controller comparison' not in (reader.pages[0].extract_text() or ''),file
 assert 'Combined device report' in (reader.pages[1].extract_text() or ''),file
 assert 'AC controller comparison' in (reader.pages[2].extract_text() or ''),file
 with pdfplumber.open(file) as toc_document:
  contents=next(table for table in toc_document.pages[1].extract_tables() if table and table[0]==['Report section','Starts on page'])
  starts=dict(contents[1:])
  assert int(starts['Combined device report'])==3,file
  rules_page=int(starts['Rules Management and temperature violations'])
  assert 'Rules Management Results' in (reader.pages[rules_page-1].extract_text() or ''),file
  individual=next(value for label,value in starts.items() if label.startswith('Individual reports'))
  if individual!='No selected devices':
   first,last=[int(n) for n in ([individual,individual] if ' - ' not in individual else individual.split(' - '))]
   assert all('Individual AC Controller Report' in (reader.pages[n-1].extract_text() or '') for n in [first,last]),file
  future=starts['AC future-cost plan']
  if future!='No future plan selected':assert 'Future Cost Projection - Recorded history' in (reader.pages[int(future)-1].extract_text() or ''),file
 assert 'Individual AC Controller Report' in text,file
 assert 'Rules Management Results' in text and 'Most Violated Temperature' in text,file
 with pdfplumber.open(file) as document:
  for page in document.pages:
   assert all(3<char['x0']<char['x1']<page.width-3 and 3<char['top']<char['bottom']<page.height-3 for char in page.chars if char['text'].strip()),file
 workbook=load_workbook(file.with_suffix('.xlsx'),data_only=True)
 cells=' '.join(str(cell.value) for sheet in workbook for row in sheet for cell in row)
 assert all(title not in cells for title in ['AC Controller Directory','Initial & Final AC Readings','AC Measurement Aggregation','Energy Consumption Ranking','AC Predictive Analytics and Executive Summary']),file
 if file.stem=='sensor-reassigned-ac':assert 'Old AC' in text and 'New AC' in text and 'Historical AC Energy Allocation' in text
 if file.stem=='sensor-selected':
  assert workbook['AC Controller Analysis'].auto_filter.ref.startswith('A7:L')
  assert 'AC ON' in text and 'AC OFF' in text
 if file.stem=='sensor-missing-power-and-rssi':assert all(label not in text for label in ['RSSI (dBm)', 'AC ON', 'AC OFF']),file
 assert all(label.lower() not in text.lower() and label.lower() not in cells.lower()
            for label in ['Confirmed', 'Physical power', 'Recorded condition', 'Estimate availability', 'Not reported', 'Unavailable']),file
 assert workbook['Rule Violations']['G5'].value==27
 assert workbook['Rule Violations']['G6'].value is None
 assert workbook['Rule Violations']['H6'].value is None
 assert 'IR setpoint above 24' in text and 'IR setpoint above 24' in cells,file
 assert 'FOREIGN_CONTROLLER_SENTINEL' not in cells and 'Histogram Gradient Boosting' not in cells and 'RPM' not in cells and 'Battery (V)' not in cells,file
 if file.stem=='sensor-changed-location':assert 'Multiple recorded locations' in cells and 'Unallocated' in text
 if file.stem=='sensor-invalid-quality':assert '9999.99' not in text
 if file.stem in ['sensor-with-ac-plan','sensor-with-missing-ac-plan']:
  assert 'Future Cost Projection - Recorded history' in text
  plan=workbook['Future Plan']
  if file.stem=='sensor-with-ac-plan':assert abs(sum(plan.cell(row,5).value for row in range(8,15))-840)<1e-8 and abs(sum(plan.cell(row,6).value for row in range(8,15))-11121.6)<1e-8
  else:assert len([cell.value for cell in plan[7] if cell.value is not None])==3
 if file.stem=='sensor-many-devices':
  assert len(reader.pages)>1
  assert all(('AC '+str(i)+' with a long registered name') in ' '.join(text.split()) for i in range(18))
 if file.stem=='sensor-duplicate-names':assert text.count('Same Device Name')>=2
 if file.stem=='sensor-reassigned-ac':assert 'Old AC' in text and 'New AC' in text and 'Historical AC Energy Allocation' in text
 if file.stem=='sensor-selected':assert 'ROOM 1 AIRCON DEVICE' in text and 'AC-esp32s3-9cd20604a7ac' not in text
 result.append(dict(file=file.name,pages=len(reader.pages),status='PASS'))
(folder/'independent-verification.json').write_text(json.dumps(result,indent=2))
`,out],{stdio:'pipe'});
  assert.deepEqual(networkAttempts,[]);assert.deepEqual(pageErrors,[]);fs.writeFileSync(path.join(out,'verification.json'),JSON.stringify({status:'PASS',checks,networkAttempts,pageErrors,rejectedInvalidSources:true},null,2));console.log('PASS '+cases.length+' combined AC PDF/XLSX cases, invalid-source rejection, historical AC allocation, AC-only analysis, raw records, numeric formulas, native dates and pagination.');
 }finally{await browser.close();}
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
