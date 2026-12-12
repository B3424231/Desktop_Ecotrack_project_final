/* Compact desktop reports. Values come only from the selected monitoring snapshot. */
(function(root){
 'use strict';
 const finite=Number.isFinite,numeric=value=>finite(value)?value:null;
 const cellValue=value=>typeof value==='string'&&/^(?:\s*|—|unavailable|unknown|not reported|not configured|not set|location unavailable|historical rule unavailable)$/i.test(value.trim())?null:value??null;
 const hasValue=value=>cellValue(value)!==null;
 const filledColumns=(head,rows)=>head.map((_,index)=>index).filter(index=>rows.some(row=>hasValue(row[index])));
 const recordedSettings=row=>root.EcoTrackAirconState?.displaySettings(row.control_snapshot,row.observed_at);
 const fmt=(value,digits=2)=>finite(value)?value.toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits}):'—';
 const energyText=value=>fmt(value,finite(value)&&value!==0&&Math.abs(value)<1?4:2);
 const hours=value=>!finite(value)?'—':value>0&&value<1?'<1':fmt(value,0);
 const safe=value=>String(cellValue(value)??'').replace(/₱/g,'PHP ').replace(/°/g,' deg ').replace(/[·•—–]/g,'-');
 const validDate=value=>value!=null&&value!==''&&finite(new Date(value).getTime());
 const stamp=value=>validDate(value)?new Date(value).toLocaleString('en-GB',{timeZone:'Asia/Singapore',day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):'—';
 const excelDate=value=>validDate(value)?new Date(new Date(value).getTime()+8*3600000):null;
 const parts=value=>String(value||'').split('·').map(part=>part.trim());
 const temperatureReading=row=>finite(row.target_temperature_c)?row.target_temperature_c:null;
 function temperatureStats(rows){
  const values=rows.map(temperatureReading).filter(finite);
  return {count:values.length,mean:values.length?values.reduce((a,b)=>a+b,0)/values.length:null,min:values.length?values.reduce((a,b)=>Math.min(a,b),Infinity):null,max:values.length?values.reduce((a,b)=>Math.max(a,b),-Infinity):null};
 }
 function snapshot(report){
  if(report.energy?.workspace&&report.energy.workspace!=='monitoring'||report.futureCost&&!['sensor','controller'].includes(report.futureCost.source))throw new Error('AC Energy Forecast exports require AC monitoring data.');
  const energy=report.energy?.available&&finite(report.energy.energy_kwh)?report.energy:null,rate=finite(report.rate)&&report.rate>=0?report.rate:null;
  const assignments=energy?.devices||[],estimates=new Map(),registry=new Map((report.devices||[]).map(item=>[item.id,item])),groups=new Map();
  for(const item of assignments){
   const previous=estimates.get(item.node_id);
   estimates.set(item.node_id,previous?{...previous,
    energy_kwh:finite(previous.energy_kwh)&&finite(item.energy_kwh)?previous.energy_kwh+item.energy_kwh:null,
    estimated_seconds:finite(previous.estimated_seconds)&&finite(item.estimated_seconds)?previous.estimated_seconds+item.estimated_seconds:null
   }:{...item});
  }
  report.rows.forEach(row=>{if(!groups.has(row.node_id))groups.set(row.node_id,{id:row.node_id,readings:[]});groups.get(row.node_id).readings.push(row);});
  const sensors=[...groups.values()].map(group=>{
   const readings=[...group.readings].sort((a,b)=>Date.parse(a.observed_at)-Date.parse(b.observed_at)),last=readings.at(-1),node=registry.get(group.id),estimate=estimates.get(group.id);
   const locations=[...new Set(readings.map(row=>row.location||''))],location=locations.length>1?'Multiple recorded locations':parts(last.location).filter(Boolean).join(' / ')||'Unassigned';
   const kwh=finite(estimate?.energy_kwh)&&estimate.energy_kwh>=0?estimate.energy_kwh:null,coverage=finite(estimate?.estimated_seconds)&&estimate.estimated_seconds>=0?estimate.estimated_seconds/3600:null;
   const name=node?.name||last.sensor_name||node?.aircon_name||last.aircon_name||'';
   const powers=readings.map(row=>recordedSettings(row)?.power).filter(power=>typeof power==='boolean');
   const on=powers.filter(Boolean).length;
   return {id:group.id,name:root.ecoDeviceDisplayName?.(name)||name,
    location,readings,kwh,cost:kwh!==null&&rate!==null?kwh*rate:null,coverage,first:readings[0],last,
    path:parts(last.location),locationChanged:locations.length>1,type:last.aircon_type,registered:node?.created_at||null,status:cellValue(last.connection_status),
    temperature:temperatureStats(readings),on:powers.length?on:null,off:powers.length?powers.length-on:null};
  });
  return {energy,rate,sensors,assignments,kwh:energy?.energy_kwh??null,cost:energy&&rate!==null?energy.energy_kwh*rate:null,coverage:energy?.estimated_unit_hours??null};
 }
 function assignmentSection(data,nodeId){
  return {key:'historical-ac-energy',title:'Historical AC Energy Allocation',head:['Historical AC','Controller','Energy (kWh)','Cost (PHP)','Coverage (hours)'],widths:[70,70,42,45,46],
   rows:data.assignments.filter(row=>!nodeId||row.node_id===nodeId).map(row=>[row.aircon_name||row.aircon_id||null,row.sensor_name||row.node_id,
    numeric(row.energy_kwh),finite(row.energy_kwh)&&data.rate!==null?row.energy_kwh*data.rate:null,finite(row.estimated_seconds)?row.estimated_seconds/3600:null]),
   note:'Each row keeps the AC and controller recorded at the time. Reassigning a controller does not move earlier energy or cost to its new AC.'};
 }
 function ruleSections(report){
  const audit=report.ruleAudit||{available:false,reason:'Rules Management history was not loaded.',events:[],rules:[],rooms:[],ruleRanking:[]},events=audit.events||[],temperature=events.filter(event=>event.type==='temperature');
  const count=value=>audit.available?value:value?value+' recorded (partial)':'—';
  const most=ranking=>ranking?.length?ranking.filter(row=>row.count===ranking[0].count).map(row=>row.name+' ('+row.count+')').join('; '):audit.available?'No recorded temperature violations':'—';
  return [
   {key:'rule-summary',title:'Rules Management Results',head:['Recorded compliance result','Selected report value'],widths:[92,181],rows:[['Recorded rule violations',count(events.length)],['Recorded temperature violations',count(temperature.length)],['Most violated temperature location',most(audit.rooms)],['Most violated temperature rule',most(audit.ruleRanking)],['History availability',audit.available?'Complete saved history snapshot':'Partial saved history'],['Source / limitations','Saved Rules Management notifications and retained audit history.']],note:'Counts use recorded events within the selected dates, time filter and AC scope. Disabled rules and dismissed notifications retain their history. Live rule evaluation is not run during export.'},
   {key:'configured-rules',title:'Applicable Saved Rules',head:['Rule ID','Type','Current condition','Enabled now','Duration (min)','Assigned location'],widths:[37,31,43,25,29,108],rows:(audit.rules||[]).map(rule=>[rule.id,rule.type,(rule.condition||'—')+' '+(rule.value??'—')+(rule.unit||''),rule.enabled?'Yes':'No',rule.duration??'—',rule.location]),note:'Current saved rules are shown here. The saved event details preserve the wording from the time of the violation.'},
   {key:'temperature-ranking',title:'Most Violated Temperature Locations',head:['Rank','Recorded location','Temperature violations'],widths:[23,205,45],rows:(audit.rooms||[]).slice(0,10).map((room,index)=>[index+1,room.name,room.count]),note:'Locations are ranked by the count of recorded temperature-rule violations, not by their highest measured temperature. Top ten locations are shown; complete events are provided in Excel.'},
   {key:'rule-history',title:'Recent Recorded Rule Violations',head:['Event time (UTC+08:00)','AC Controller Name','Recorded location','Recorded temperature','Saved event detail'],dates:[0],widths:[36,45,55,34,103],rows:events.slice(0,10).map(event=>[event.time,event.device,event.location,event.recordedValue,event.message]),note:'Showing '+Math.min(10,events.length)+' of '+events.length+' recorded violations. Excel contains the complete list.'}
  ];
 }
 function analysisSections(report,data){
  const rooms=new Map(),statuses=new Map();
  for(const sensor of data.sensors){
   const path=sensor.locationChanged?['Multiple recorded locations','Unallocated','Unallocated']:sensor.path.map(value=>value||'Unassigned');
   while(path.length<3)path.push('Unassigned');
   const key=JSON.stringify(path);if(!rooms.has(key))rooms.set(key,{path,kwh:0,missing:0});const room=rooms.get(key);
   if(sensor.kwh===null||sensor.locationChanged)room.missing++;else room.kwh+=sensor.kwh;
   if(sensor.status)statuses.set(sensor.status,(statuses.get(sensor.status)||0)+1);
  }
  const ranking=[...rooms.values()].sort((a,b)=>(b.missing?-1:b.kwh)-(a.missing?-1:a.kwh));
  const temperature=temperatureStats(report.rows);
  const settingsRecorded=data.sensors.some(sensor=>sensor.on!==null);
  return [
   {key:'directory',title:'AC Controller Directory',head:['AC Controller Name','Building','Floor','Room','AC type','Local registry date','Latest recorded status'],dates:[5],widths:[56,34,22,30,43,43,30],rows:data.sensors.map(sensor=>[sensor.name,sensor.path[0]||'Unassigned',sensor.path[1]||'Unassigned',sensor.path[2]||'Unassigned',sensor.type,sensor.registered,sensor.status]),note:'Locations and connectivity come from the last selected reading. Multiple recorded locations are left unallocated in room energy rankings.'},
   ...ruleSections(report),
   {key:'readings',title:'Initial & Final AC Readings',head:['AC Controller Name','Reading','Timestamp (UTC+08:00)','Recorded location','AC target setpoint (C)','RSSI (dBm)'],dates:[2],widths:[55,18,43,55,29,25],rows:data.sensors.flatMap(sensor=>[['First',sensor.first],['Last',sensor.last]].map(([label,row])=>[sensor.name,label,row.observed_at,parts(row.location).join(' / '),temperatureReading(row),row.rssi_dbm])),note:'First and last readings are selected for each AC controller.'},
   {key:'aggregation',title:'AC Measurement Aggregation',head:['AC Controller Name','Readings','Mean temperature (C)','Min temperature (C)','Max temperature (C)','AC ON','AC OFF'],widths:[62,23,31,31,31,31,31],rows:data.sensors.map(sensor=>[sensor.name,sensor.readings.length,sensor.temperature.mean,sensor.temperature.min,sensor.temperature.max,sensor.on,sensor.off]),note:settingsRecorded?'AC ON and AC OFF count readings with the corresponding recorded Aircon Control setting.':'Temperature summaries use recorded AC target setpoints.'},
   {key:'ranking',title:'Energy Consumption Ranking',head:['Rank','Building','Floor','Room','Energy (kWh)','Cost (PHP)','Coverage'],widths:[17,49,28,48,35,35,61],rows:ranking.map((room,index)=>[room.missing?null:index+1,...room.path,room.missing?null:room.kwh,room.missing||data.rate===null?null:room.kwh*data.rate,room.missing?null:'Covered AC estimate']),note:'Rankings use the selected AC model intervals and saved reading locations.'},
   {key:'status',title:'Recorded AC Settings and Connectivity',head:['Recorded measure','Count','Unit'],widths:[135,55,83],rows:[['AC ON',settingsRecorded?data.sensors.reduce((sum,sensor)=>sum+sensor.on,0):null,'readings'],['AC OFF',settingsRecorded?data.sensors.reduce((sum,sensor)=>sum+sensor.off,0):null,'readings'],...[...statuses].map(([status,count])=>['Latest recorded connectivity: '+status,count,'AC controllers'])].filter(row=>hasValue(row[1])),note:'Connectivity comes from the final selected record.'},
   {key:'thermal',title:'Thermal Analysis',head:['Recorded measurement','Valid readings','Minimum','Mean','Maximum','Unit'],widths:[85,35,35,35,35,48],rows:[['Temperature',temperature.count,temperature.min,temperature.mean,temperature.max,'C']],note:'Temperature uses recorded AC target setpoints. Missing and invalid readings are excluded; historical readings are not overwritten.'},
   {key:'model',title:'AC Predictive Analytics and Executive Summary',head:['Prediction metric','AC Energy Forecast value'],widths:[77,196],rows:[['Model',({extra_trees:'Extra Trees',random_forest:'Random Forest',xgboost:'XGBoost'})[report.energy?.model] || 'Recorded AC energy estimate'],['Model inputs','Recorded target temperature, blower fan setting, operating mode and timestamps'],['Energy basis','Covered recorded AC control intervals'],['Estimated energy (kWh)',data.kwh],['Estimated cost (PHP)',data.cost],['Modeled interval coverage (unit-hours)',data.coverage],['Selected readings / AC controllers',report.rows.length+' readings / '+data.sensors.length+' devices']],note:'Temperature values are recorded AC target setpoints. Future cost uses the entered AC plan.'},
   assignmentSection(data)
  ];
 }
 function numberFormat(section,column,index){
  if(section.key==='device-profile'&&index===2)return column===1?'#,##0.0000':column===3?'#,##0.00':'#,##0';
  if(section.key==='intervals')return column===1?'#,##0.0000':column===2?'#,##0.00':column===3?'[>=1]0;[>0]"<1";0':'#,##0';
  if(section.key==='readings')return column===4?'0.0':'#,##0';
  if(section.key==='aggregation')return column>=2&&column<=4?'0.0':'#,##0';
  if(section.key==='ranking')return column===4?'#,##0.0000':column===5?'#,##0.00':'#,##0';
  if(section.key==='thermal')return column>=2&&column<=4&&index===0?'0.0':'#,##0';
  if(section.key==='model')return index===3?'#,##0.0000':index===4?'#,##0.00':index===5?'[>=1]0;[>0]"<1";0':'#,##0';
  return '#,##0';
 }
 function intervalSection(report,data){
  return {key:'intervals',title:'Energy and Cost by Interval',head:['Timestamp (UTC+08:00)','Energy (kWh)','Cost (PHP)','Coverage (unit-hours)','Estimate status'],dates:[0],widths:[60,42,42,45,84],rows:(data.energy?.points||[]).map(point=>{
   const kwh=finite(point.energy_kwh)&&point.energy_kwh>=0?point.energy_kwh:null;
   return [point.observed_at,kwh,kwh!==null&&data.rate!==null?kwh*data.rate:null,finite(point.estimated_seconds)&&point.estimated_seconds>=0?point.estimated_seconds/3600:null,kwh===null?'No covered AC estimate':'Covered AC model interval'];
  }),note:'Interval costs use the selected tariff.'};
 }
 function excel(report){
  const data=snapshot(report),book=new root.ExcelJS.Workbook(),audit=report.ruleAudit||{available:false,rules:[],events:[]};
  book.creator='EcoTrack';book.created=report.generated;book.calcProperties.fullCalcOnLoad=true;
  const ink='FF194D34',pale='FFF5F8F5',line='FFE0E7E2',muted='FF65796C',font={name:'Aptos',size:10,color:{argb:ink}};
  const hourFormat='[>=1]0;[>0]"<1";0',dateFormat='mmm d, yyyy',stampFormat=dateFormat+' h:mm:ss AM/PM';
  const deviceSheet=book.addWorksheet('AC Controller Analysis'),intervals=book.addWorksheet('Energy Intervals'),violations=book.addWorksheet('Rule Violations'),settings=book.addWorksheet('Rule Settings'),plan=report.futureCost?book.addWorksheet('Future Plan'):null,logs=book.addWorksheet('AC Controller Telemetry Logs');
  function writeRow(sheet,index,values,header=false){
   const row=sheet.getRow(index);
   row.values=values.map(cellValue);
   row.height=header?40:28;
   row.eachCell({includeEmpty:true},cell=>{
    cell.font={...font,bold:header,color:{argb:header?'FFFFFFFF':ink}};
    cell.alignment={vertical:'middle',horizontal:header?'left':typeof cell.value==='number'||cell.value?.formula?'right':'left',wrapText:true,indent:1};
    cell.border={bottom:{style:'hair',color:{argb:line}}};
    if(header||index%2===0)cell.fill={type:'pattern',pattern:'solid',fgColor:{argb:header?ink:pale}};
   });
   if(!header)row.height=Math.max(28,...values.map((value,column)=>{
    const display=value?.formula?value.result:value;
    return String(display??'').split('\n').reduce((height,part)=>height+Math.max(1,Math.ceil(part.length/Math.max(12,sheet.columns[column].width-4))),0)*13+8;
   }));
   return row;
  }
  function writeTable(sheet,{title,fields,records,header=4,metadata=[],formulas={}}){
   const rows=records.filter(row=>row.some(hasValue));
   const columns=filledColumns(fields,rows);
   const widthCount=Math.max(columns.length,...metadata.map(([,values])=>values.length),1);
   sheet.columns=Array.from({length:widthCount},(_,index)=>({width:fields[columns[index]]?.[1]??32}));
   if(widthCount>1){sheet.mergeCells(2,1,2,widthCount);sheet.mergeCells(3,1,3,widthCount);}
   sheet.getCell('A2').value=title;sheet.getCell('A2').font={...font,bold:true,size:16};sheet.getRow(2).height=34;
   sheet.getCell('A3').value=[report.date,report.scope,report.time,'UTC+08:00'].filter(hasValue).join(' | ');
   sheet.getCell('A3').font={...font,size:9,color:{argb:muted}};sheet.getCell('A3').alignment={wrapText:true};sheet.getRow(3).height=28;
   for(const [index,values] of metadata)writeRow(sheet,index,values);
   const address=column=>columns.includes(column)?String.fromCharCode(65+columns.indexOf(column)):null;
   if(!columns.length){writeRow(sheet,header,['No recorded AC data in this selection.']);return {address,last:header};}
   sheet.views=[{state:'frozen',ySplit:header,xSplit:Math.min(2,columns.length),showGridLines:false}];
   writeRow(sheet,header,columns.map(column=>fields[column][0]),true);
   rows.forEach((values,index)=>{
    const indexInSheet=header+1+index;
    const row=writeRow(sheet,indexInSheet,columns.map(column=>{
     const value=cellValue(values[column]);
     if(value===null||!formulas[column])return value;
     const formula=formulas[column](address,indexInSheet,values);
     return formula?{formula,result:value}:value;
    }));
    columns.forEach((column,index)=>{if(fields[column][2])row.getCell(index+1).numFmt=fields[column][2];});
   });
   const last=header+rows.length,end=String.fromCharCode(64+columns.length);
   sheet.autoFilter={from:'A'+header,to:end+last};
   sheet.pageSetup={orientation:'landscape',paperSize:9,fitToPage:true,fitToWidth:1,fitToHeight:0,printTitlesRow:'1:'+header,printArea:'A1:'+String.fromCharCode(64+widthCount)+last,margins:{left:.3,right:.3,top:.4,bottom:.4}};
   sheet.headerFooter.oddFooter='&LEcoTrack AC analysis&RPage &P of &N';
   return {address,last};
  }
  const events=audit.events||[];
  const violationTable=writeTable(violations,{title:'Recorded Rule Violation Dataset',
   fields:[['Event timestamp (UTC+08:00)',28,stampFormat],['Monitoring ID',35],['AC Controller Name',28],['Recorded location',43],['Rule ID',25],['Rule type',20],['Recorded temperature',21,'0.0'],['Unit',14],['Saved event message',72],['Inbox dismissed',18],['Archived locally',16],['Event ID',37]],
   records:events.map(event=>[excelDate(event.time),event.nodeId,event.device,event.location,event.ruleId,event.type,numeric(event.value),event.unit,event.message,Boolean(event.dismissed),Boolean(event.archived),String(event.id)])});
  if(!audit.available)violations.getCell('A3').value+=' | Retained events only';
  const eventId=violationTable.address(1),eventType=violationTable.address(5);
  const deviceRows=data.sensors.map(sensor=>{
   const count=events.filter(event=>event.nodeId===sensor.id&&event.type==='temperature').length;
   return [sensor.name,sensor.location,sensor.readings.length,sensor.kwh,sensor.cost,sensor.coverage,sensor.temperature.mean,sensor.temperature.min,sensor.temperature.max,sensor.on,sensor.off,audit.available||count?count:null];
  });
  const metadata=[];
  if(data.rate!==null)metadata.push([4,['Tariff (PHP / kWh)',data.rate]]);
  if(hasValue(report.provider))metadata.push([5,['Utility provider',report.provider]]);
  writeTable(deviceSheet,{title:'AC Controller Analysis',header:7,metadata,
   fields:[['AC Controller Name',34],['Recorded location',43],['Readings',14],['Energy (kWh)',19,'#,##0.0000'],['Cost (PHP)',19,'#,##0.00'],['Model coverage (h)',21,hourFormat],['Mean temperature (C)',18,'0.0'],['Min temperature (C)',18,'0.0'],['Max temperature (C)',18,'0.0'],['AC ON',18],['AC OFF',18],['Loaded temperature violations',24]],
   records:deviceRows,formulas:{
    4:(address,index)=>address(3)+index+'*$B$4',
    11:(_,index)=>{
     if(!eventId||!eventType)return null;
     const sensor=data.sensors[index-8];
     const range=letter=>"'Rule Violations'!$"+letter+"$5:$"+letter+"$"+violationTable.last;
     return 'COUNTIFS('+range(eventId)+',"'+String(sensor.id).replace(/"/g,'""')+'",'+range(eventType)+',"temperature")';
    }
   }});
  if(data.rate!==null)deviceSheet.getCell('B4').numFmt='0.00';
  const reassigned=data.assignments.some(row=>row.aircon_id&&data.assignments.some(other=>other.node_id===row.node_id&&other.aircon_id&&other.aircon_id!==row.aircon_id));
  if(reassigned)writeTable(book.addWorksheet('Historical AC Allocation'),{title:'Historical AC Energy Allocation',header:7,
   metadata:data.rate===null?[]:[[4,['Tariff (PHP / kWh)',data.rate]]],
   fields:[['Historical AC',35],['Controller',35],['Energy (kWh)',22,'#,##0.0000'],['Cost (PHP)',22,'#,##0.00'],['Coverage (hours)',22,hourFormat]],
   records:assignmentSection(data).rows,formulas:{3:(address,index)=>address(2)+index+'*$B$4'}});
  writeTable(intervals,{title:'AC Energy Interval Data',
   fields:[['Timestamp (UTC+08:00)',28,stampFormat],['Energy (kWh)',24,'#,##0.0000'],['Cost (PHP)',24,'#,##0.00'],['Coverage (unit-hours)',26,hourFormat],['Estimate status',40]],
   records:intervalSection(report,data).rows.map(values=>[excelDate(values[0]),...values.slice(1)]),
   formulas:{2:(address,index)=>address(1)+index+"*'AC Controller Analysis'!$B$4"}});
  writeTable(settings,{title:'Saved Rule Settings Dataset',
   fields:[['Rule ID',28],['Rule type',20],['Comparator',20],['Value',16],['Unit',14],['Enabled now',17],['Duration (min)',22],['Start date',22,dateFormat],['End date',22,dateFormat],['Start time',22],['End time',22],['Assigned location',45],['Target monitoring IDs',48]],
   records:(audit.rules||[]).map(rule=>[String(rule.id),rule.type,rule.condition,hasValue(rule.value)?numeric(Number(rule.value)):null,rule.unit,Boolean(rule.enabled),rule.duration,rule.start_date?new Date(rule.start_date+'T00:00:00Z'):null,rule.end_date?new Date(rule.end_date+'T00:00:00Z'):null,rule.start_time,rule.end_time,rule.location,(rule.deviceIds||[]).join(', ')])});
  if(plan){
   const future=report.futureCost,planRows=[];
   for(const day of future.rows||[])for(const device of future.devices||[]){
    const kwh=day.hours===0?0:finite(device.rate)?device.rate*day.hours:null;
    const cost=kwh!==null&&finite(future.tariff)?kwh*future.tariff:null;
    planRows.push([new Date(day.date+'T00:00:00Z'),device.name,day.hours,numeric(device.rate),kwh,cost,finite(device.rate)?(future.source==='controller'?'AC control-model estimate':'Covered AC history'):null]);
   }
   const planTariff=finite(future.tariff)?future.tariff:null;
   const planMetadata=planTariff===null?[]:[[4,['Tariff (PHP / kWh)',planTariff===data.rate?{formula:"'AC Controller Analysis'!$B$4",result:planTariff}:planTariff]]];
   writeTable(plan,{title:'AC Future Plan Calculation Data',header:7,metadata:planMetadata,
    fields:[['Planned date',23,dateFormat],['AC Controller Name',28],['Planned hours',22,hourFormat],[future.source==='controller'?'Estimated kWh per planned hour':'Historical kWh per hour',26,'#,##0.0000'],['Planned energy (kWh)',25,'#,##0.0000'],['Planned cost (PHP)',24,'#,##0.00'],['Rate coverage',40]],
    records:planRows,formulas:{4:(address,index,values)=>finite(values[3])?address(2)+index+'*'+address(3)+index:null,5:(address,index)=>address(4)+index+'*$B$4'}});
   if(planTariff!==null)plan.getCell('B4').numFmt='0.00';
  }
  const logRows=report.eventRows??report.rows,logValues=report.eventValues??report.values;
  const registeredNames=new Map((report.devices||[]).map(device=>[device.id,device.name]));
  const selected=report.headings.map((label,index)=>({label,index})).filter(({label})=>label!=='Battery (V)'&&!/^Airflow(?: (?:pressure|indicator))? \((?:RPM|%)\)$/i.test(label));
  const widths={'Timestamp (UTC+08:00)':25,'AC Controller Name':27,Building:22,Floor:14,Room:19,
   'Attached Aircon Type':26,'AC State':20,'Blower Fan Speed':22,'RSSI (dBm)':15,'Recorded Status':22};
  writeTable(logs,{title:report.eventRows?'Recorded Aircon Control Settings':'Complete Recorded AC Controller Telemetry',
   fields:selected.map(({label,index})=>[label,widths[label]??20,index===0?stampFormat:label.startsWith('Temperature')?'0.000':label==='RSSI (dBm)'?'0':null]),
   records:logRows.map((row,index)=>selected.map(({label,index:column})=>{
    if(column===0)return excelDate(row.observed_at);
    if(label==='AC State'&&!report.eventRows)return recordedSettings(row)?.modeLabel;
    const name=label==='AC Controller Name'?cellValue(registeredNames.get(row.node_id)):null;
    if(name!==null)return root.ecoDeviceDisplayName?.(name)||name;
    return logValues?.[index]?.[column];
   }))});
  return book;
 }

 function buckets(report,points){
  const daily=report.period==='daily',groups=new Map();
  for(const point of points||[]){
   const date=validDate(point.observed_at)?new Date(new Date(point.observed_at).getTime()+8*3600000).toISOString():null;
   const key=date?date.slice(0,daily?13:10):'—',label=date?(daily?date.slice(11,13)+':00':date.slice(5,10)):'—';
   if(!groups.has(key))groups.set(key,{key,label,value:null,partial:false});const item=groups.get(key);
   if(finite(point.energy_kwh)&&point.energy_kwh>=0)item.value=(item.value??0)+point.energy_kwh;else item.partial=true;
  }
  const sorted=[...groups.values()].sort((a,b)=>a.key.localeCompare(b.key)),stride=Math.max(1,Math.ceil(sorted.length/12)),result=[];
  for(let i=0;i<sorted.length;i+=stride){const group=sorted.slice(i,i+stride),values=group.map(item=>item.value).filter(finite);result.push({label:group.length===1?group[0].label:group[0].label+'-'+group.at(-1).label,value:values.length?values.reduce((a,b)=>a+b,0):null,partial:group.some(item=>item.partial||item.value===null)});}
  return {items:result,title:stride>1?'Estimated energy by interval':daily?'Estimated energy by hour':'Estimated energy by day'};
 }
 function appendAnalysisPdf(doc,report,data){
  const W=doc.internal.pageSize.getWidth(),H=doc.internal.pageSize.getHeight(),M=12,C=W-M*2,ink=[25,77,52],muted=[101,121,108],green=[17,149,108],line=[224,232,226];let y=30,pageTitle='';
  function text(value,x,top,size=8,bold=false,color=ink,options={}){doc.setFont('helvetica',bold?'bold':'normal');doc.setFontSize(size);doc.setTextColor(...color);doc.text(Array.isArray(value)?value.map(safe):safe(value),x,top,options);}
  function header(title){text(title,M,17,14,true);text(report.date,W-M,24,7,false,muted,{align:'right'});}
  function page(title){doc.addPage();pageTitle=title;header(title);y=33;}
  function note(value){doc.setFont('helvetica','normal');doc.setFontSize(7);const lines=doc.splitTextToSize(safe(value),C);if(y+lines.length*3.4>H-19){page(pageTitle+' (continued)');}text(lines,M,y,7,false,muted);y+=lines.length*3.4+7;}
  function display(section,value,column,index){
   if((section.dates||[]).includes(column))return stamp(value);
   if(!finite(value))return cellValue(value)??'';
   const format=numberFormat(section,column,index);if(format.includes('<1'))return hours(value);
   return fmt(value,format.includes('0.0000')?4:format.includes('0.000')?3:format.includes('0.00')?2:format.includes('0.0')?1:0);
  }
  function table(section,showTitle=true){
   const pairs=section.key==='model'||section.key==='rule-summary';
   const records=section.rows.map((row,index)=>({row,index})).filter(({row})=>pairs?hasValue(row[1]):row.some(hasValue));
   const columns=filledColumns(section.head,records.map(({row})=>row));
   if(!columns.length){
    if(showTitle){text(section.title,M,y,10,true);y+=6;}
    note('No AC records in this selection.');
    return;
   }
   const head=columns.map(index=>section.head[index]);
   const widths=columns.map(index=>section.widths?.[index]||1),sum=widths.reduce((a,b)=>a+b,0);
   const columnStyles=Object.fromEntries(widths.map((width,index)=>[index,{cellWidth:C*width/sum}]));
   const rows=records.map(({row,index})=>columns.map(column=>display(section,row[column],column,index)));
   let required=35;
   if(rows.length<=3){
    const fontSize=section.head.length>6?7.3:8,padding=section.key==='intervals'?2:2.4;
    doc.setFont('helvetica','normal');doc.setFontSize(fontSize);
    const height=values=>Math.max(...values.map((value,column)=>doc.splitTextToSize(safe(value),Math.max(8,columnStyles[column].cellWidth-padding*2)).length))*fontSize*.41+padding*2;
    required=height(head)+rows.reduce((total,values)=>total+height(values),0);
    doc.setFontSize(7);required+=doc.splitTextToSize(safe(section.note),C).length*3+13;
   }
   if(y+required>H-19)page(section.title);else if(showTitle){text(section.title,M,y,10,true);y+=6;}
   if(section.key==='intervals')columns.forEach((column,index)=>{if(column>=1&&column<=3)columnStyles[index].halign='right';});
   doc.autoTable({startY:y,margin:{left:M,right:M,top:32,bottom:20},head:[head.map(safe)],body:rows.map(values=>values.map(safe)),foot:[[{content:safe(section.note),colSpan:head.length}]],showFoot:'lastPage',footStyles:{fontStyle:'normal',fontSize:7,fillColor:[255,255,255],textColor:muted,cellPadding:{top:4,right:0,bottom:2,left:0}},theme:'striped',rowPageBreak:'avoid',styles:{font:'helvetica',fontSize:section.head.length>6?7.3:8,cellPadding:section.key==='intervals'?2:2.4,overflow:'linebreak',valign:'middle',textColor:ink},columnStyles,headStyles:{fillColor:ink,textColor:[255,255,255],fontStyle:'bold'},alternateRowStyles:{fillColor:[245,248,245]},didDrawPage(hook){if(hook.pageNumber>1)header(section.title+' (continued)');}});
   y=doc.lastAutoTable.finalY+7;
  }
  function profile(title,items,unit,color){
   if(y+65>H-19)page(pageTitle+' (continued)');text(title,M,y,10,true);text(unit,W-M,y,7,false,muted,{align:'right'});y+=8;
   const valid=items.filter(item=>finite(item.value));
   if(!valid.length){text('No valid AC data in this selection.',M,y+16,9,false,muted);y+=47;return;}
   const x=M+15,top=y,width=C-20,height=34,min=Math.min(0,...valid.map(item=>item.value)),max=Math.max(0,...valid.map(item=>item.value)),span=max-min||1,upper=max+span*.15;
   const position=value=>top+height-(value-min)/(upper-min)*height;
   for(let tick=0;tick<=3;tick++){const value=min+(upper-min)*tick/3,py=position(value);doc.setDrawColor(...line);doc.setLineWidth(.2);doc.line(x,py,x+width,py);text(fmt(value,upper<1?3:1),x-2,py+1,6,false,muted,{align:'right'});}
   const step=width/items.length,barW=Math.min(12,step*.55);
   items.forEach((item,index)=>{const cx=x+step*(index+.5);text(item.label,cx,top+height+5,items.length>9?5.5:6.5,false,muted,{align:'center'});if(!finite(item.value))return;const py=position(item.value),zero=position(0);doc.setFillColor(...color);if(item.value===0)doc.circle(cx,zero,.5,'F');else doc.rect(cx-barW/2,Math.min(py,zero),barW,Math.abs(zero-py),'F');text(fmt(item.value,unit==='kWh'&&Math.abs(item.value)<1?4:unit==='%'?0:unit==='C'?1:2),cx,Math.max(top-1,Math.min(py,zero)-2),6,false,ink,{align:'center'});});y+=52;
  }
  const sections=new Map(analysisSections(report,data).map(section=>[section.key,section]));
  page('AC Controller Directory');table(sections.get('directory'),false);
  const rulesPage=doc.internal.getNumberOfPages();
  page('Rules Management Results');for(const key of ['rule-summary','configured-rules','temperature-ranking','rule-history'])table(sections.get(key),key!=='rule-summary');
  page('Initial & Final AC Readings');table(sections.get('readings'),false);table(sections.get('aggregation'));
  page('AC Energy Ranking and Interval Audit');table(sections.get('ranking'));const intervals=intervalSection(report,data),summarized=buckets(report,data.energy?.points).items;table({...intervals,dates:[],head:['Local interval','Energy (kWh)','Cost (PHP)','Coverage'],widths:[60,50,50,113],rows:summarized.map(item=>[item.label,item.value,finite(item.value)&&data.rate!==null?item.value*data.rate:null,item.partial?'Partial AC estimate':item.value===null?'—':'Covered AC intervals']),note:'This PDF summarizes local hourly/daily intervals. Complete native timestamps, interval values, coverage and calculation formulas are supplied in Excel.'});
  page('AC Energy & Utility Cost Analytics');const energy=buckets(report,data.energy?.points).items;profile('Estimated AC Energy Profile',energy,'kWh',green);note('Cost uses AC estimated energy multiplied by the selected electricity tariff.');
  page('Visual Analytics - AC Measurements');
  const groups=new Map(),daily=report.period==='daily';
  for(const row of report.rows){if(!validDate(row.observed_at))continue;const local=new Date(Date.parse(row.observed_at)+8*3600000).toISOString(),key=local.slice(0,daily?13:10);if(!groups.has(key))groups.set(key,{key,sum:0,count:0});const item=groups.get(key),value=temperatureReading(row);if(value!==null){item.sum+=value;item.count++;}}
  const ordered=[...groups.values()].sort((a,b)=>a.key.localeCompare(b.key)),step=Math.max(1,Math.ceil(ordered.length/12)),items=[];
  for(let i=0;i<ordered.length;i+=step){const group=ordered.slice(i,i+step),count=group.reduce((sum,item)=>sum+item.count,0),label=item=>daily?item.key.slice(11)+':00':item.key.slice(5);items.push({label:group.length===1?label(group[0]):label(group[0])+'-'+label(group.at(-1)),value:count?group.reduce((sum,item)=>sum+item.sum,0)/count:null});}
  profile('AC target setpoint (C)',items,'C',green);
  note('Temperature profiles show recorded AC target setpoints by local hour/day. Aggregated intervals retain their original dates; missing measurements are not interpolated.');
  page('AC Thermal and Power Analysis');table(sections.get('thermal'),false);table(sections.get('status'));
  page('AC Predictive Analytics and Executive Summary');table(sections.get('model'),false);table(sections.get('historical-ac-energy'));
  const deviceMap=new Map((report.devices||[]).map(device=>[device.id,device]));for(const sensor of data.sensors)if(!deviceMap.has(sensor.id))deviceMap.set(sensor.id,{id:sensor.id,name:sensor.name});
  const devicePages=[];
  for(const device of deviceMap.values()){
   const sensor=data.sensors.find(item=>item.id===device.id),name=sensor?.name||device.name||device.aircon_name||'';
   page('Individual AC Controller Report');devicePages.push({id:device.id,name,page:doc.internal.getNumberOfPages()});
   table({key:'device-profile',title:name,head:['Device measure','Selected AC value','Device measure','Selected AC value'],widths:[46,91,46,90],rows:[['AC Controller Name',name,'',''],['Recorded location',sensor?.location||device.location||'No recorded location','Selected readings',sensor?.readings.length||0],['Estimated energy (kWh)',sensor?.kwh??null,'Estimated cost (PHP)',sensor?.cost??null],['Model coverage (hours)',finite(sensor?.coverage)?hours(sensor.coverage):'—','Latest recorded connectivity',sensor?.status||'—'],['Mean temperature (C)',finite(sensor?.temperature.mean)?fmt(sensor.temperature.mean,1):'—','',''],[sensor?.on==null?'':'AC ON',sensor?.on,sensor?.off==null?'':'AC OFF',sensor?.off]].map(row=>row.map((value,index)=>index%2===0&&!hasValue(row[index+1])?'':value)),note:'This page shows recorded settings and readings for the selected AC controller.'});
   if(data.assignments.filter(row=>row.node_id===device.id).length>1)table(assignmentSection(data,device.id));
   const audit=root.EcoTrackReportRules?.forDevice(report.ruleAudit,device.id)||{available:false,events:[],rules:[],rooms:[],ruleRanking:[],reason:'Device rule attribution is missing.'};
   if(audit.events.length){const history=ruleSections({...report,ruleAudit:audit}).find(section=>section.key==='rule-history');table({...history,title:'Recorded Violations for This Device',rows:history.rows.slice(0,5),note:`${audit.events.length} available violations are explicitly linked to this device; showing up to five recent records. Room-only events remain in the combined report and are not assigned to an individual AC. `+(audit.available?'':audit.reason||'Cloud history is incomplete.')});}
   else note(audit.available?'No recorded violations are explicitly linked to this AC in the selected period. Room-only events are included in the combined report.':'Only retained device rule history is included.');
  }
  return {rulesPage:rulesPage+1,devicePages};
 }
 function pdf(report){
  const data=snapshot(report),doc=new root.jspdf.jsPDF({orientation:'landscape',unit:'mm',format:'a4'}),W=doc.internal.pageSize.getWidth(),H=doc.internal.pageSize.getHeight(),M=12,C=W-2*M;
  const ink=[25,77,52],muted=[101,121,108],green=[17,149,108],pale=[243,248,245],line=[224,232,226];
  const text=(content,x,y,size=9,bold=false,color=ink,options={})=>{doc.setFont('helvetica',bold?'bold':'normal');doc.setFontSize(size);doc.setTextColor(...color);doc.text(safe(content),x,y,options);};
  function wrapped(content,x,y,width,size=8,color=muted){doc.setFont('helvetica','normal');doc.setFontSize(size);doc.setTextColor(...color);const lines=doc.splitTextToSize(safe(content),width);doc.text(lines,x,y);return y+lines.length*size*.36;}
  const money=value=>finite(value)?'PHP '+fmt(value):'—';
  // Reserve a dedicated cover and contents page before the combined report.
  doc.addPage();doc.addPage();
  text('EcoTrack',M,13,13,true,green);text('AC Energy Report',M,23,21,true);text(`${report.period.charAt(0).toUpperCase()+report.period.slice(1)} monitoring summary - ${report.date}`,M,30,9,false,muted);
  doc.setFont('helvetica','bold');doc.setFontSize(9);const scope=doc.splitTextToSize(safe(report.scope),76);doc.setTextColor(...ink);doc.text(scope,W-M,15,{align:'right'});
  const rightBottom=15+scope.length*3.5;text(report.time+' | UTC+08:00',W-M,rightBottom+3,8,false,muted,{align:'right'});text('Generated '+stamp(report.generated),W-M,rightBottom+8,7.5,false,muted,{align:'right'});
  let y=Math.max(37,rightBottom+13);doc.setDrawColor(...line);doc.line(M,y-4,W-M,y-4);
  const tariffDetails=[data.rate===null?null:'PHP '+fmt(data.rate)+' / kWh',report.provider].filter(hasValue);
  y=wrapped([data.sensors.length+' AC controllers',...tariffDetails].join(' | '),M,y,C,8)+5;
  const cards=[['ESTIMATED ENERGY',data.kwh===null?null:energyText(data.kwh)+' kWh','Covered recorded AC intervals'],['ESTIMATED COST',money(data.cost),'Energy x selected tariff']].filter(([,value])=>hasValue(value));
  const cardW=(C-6*Math.max(0,cards.length-1))/Math.max(1,cards.length);
  cards.forEach(([label,value,note],index)=>{const x=M+index*(cardW+6);doc.setFillColor(...pale);doc.rect(x,y,cardW,25,'F');doc.setFillColor(...green);doc.rect(x,y,.8,25,'F');text(label,x+5,y+6,7,true,muted);let size=19;doc.setFont('helvetica','bold');while(size>10){doc.setFontSize(size);if(doc.getTextWidth(safe(value))<cardW-10)break;size-=.5;}text(value,x+5,y+15,size,true);text(note,x+5,y+21,6.5,false,muted);});
  if(cards.length)y+=32;
  text('AC controller comparison',M,y,11,true);text('Energy and cost are estimates',W-M,y,7,false,muted,{align:'right'});y+=4;
  const headings=['AC Controller Name','Location','Energy (kWh)','Est. cost','Estimate coverage'];
  const observations=data.sensors.map(sensor=>[sensor.name,sensor.location,energyText(sensor.kwh),money(sensor.cost),finite(sensor.coverage)?hours(sensor.coverage)+' h':null]);
  const totals=[null,null,energyText(data.kwh),money(data.cost),finite(data.coverage)?hours(data.coverage)+' h':null];
  const columns=filledColumns(headings,[...observations,totals]);
  if(columns.length){
   const body=observations.map(values=>columns.map(index=>safe(values[index])));
   const hasTotals=totals.some(hasValue);
   if(hasTotals){
    const summary=columns.map(index=>safe(totals[index]));
    if(columns[0]===0)summary[0]='Total';
    body.push(summary);
   }
   doc.autoTable({startY:y,margin:{top:28,bottom:18,left:M,right:M},head:[columns.map(index=>headings[index])],body,theme:'plain',rowPageBreak:'avoid',styles:{font:'helvetica',fontSize:8,cellPadding:{top:2,right:3,bottom:2,left:3},textColor:ink,overflow:'linebreak',valign:'middle',lineWidth:0},headStyles:{fillColor:ink,textColor:[255,255,255],fontStyle:'bold',fontSize:7.5},alternateRowStyles:{fillColor:[246,249,246]},columnStyles:Object.fromEntries(columns.map((column,index)=>[index,column>=2?{halign:'right'}:{}])),
    didParseCell(hook){if(hasTotals&&hook.section==='body'&&hook.row.index===body.length-1){hook.cell.styles.fillColor=[237,245,239];hook.cell.styles.fontStyle='bold';}},
    didDrawPage(hook){if(hook.pageNumber>1){text('AC Energy Report - Device comparison (continued)',M,15,13,true);text(report.date,W-M,21,8,false,muted,{align:'right'});}}
   });
   y=doc.lastAutoTable.finalY+7;
  }else{
   text('No AC controller readings in this period.',M,y+4,8,false,muted);
   y+=16;
  }
  if(y+55>H-18){doc.addPage();text('AC Energy Report - Trend and measurements',M,16,13,true);text(report.date,W-M,22,8,false,muted,{align:'right'});y=32;}
  const chartW=168,gap=8,rightX=M+chartW+gap,chart=buckets(report,data.energy?.points);
  text(chart.title,M,y,10,true);text('kWh',M+chartW,y,7,false,muted,{align:'right'});text('Recorded measurements',rightX+4,y,10,true);
  const entries=chart.items,valid=entries.filter(item=>finite(item.value));
  if(!valid.length){text('No estimated intervals in this selection.',M+chartW/2,y+23,9,false,muted,{align:'center'});}
  else{
   const x=M+10,top=y+9,width=chartW-13,height=30,max=Math.max(...valid.map(item=>item.value))*1.15||1;
   for(let i=0;i<=3;i++){const py=top+height-i*height/3;doc.setDrawColor(...line);doc.setLineWidth(.2);doc.line(x,py,x+width,py);text(fmt(max*i/3,max<1?3:1),x-2,py+1,6,false,muted,{align:'right'});}
   const step=width/entries.length,barW=Math.min(11,step*.55);
   entries.forEach((item,index)=>{const cx=x+step*(index+.5);text(item.label,cx,top+height+5,entries.length>8?5.5:6.5,false,muted,{align:'center'});if(item.value===null)return;const bh=item.value/max*height;doc.setFillColor(...(item.partial?[134,179,155]:green));if(bh>0)doc.roundedRect(cx-barW/2,top+height-bh,barW,bh,.6,.6,'F');else{doc.setFillColor(...green);doc.circle(cx,top+height,.5,'F');}text(energyText(item.value),cx,top+height-bh-2,6,false,ink,{align:'center'});});
  }
  doc.setDrawColor(...line);doc.line(rightX,y-3,rightX,y+47);
  const measurements=[['Telemetry readings',fmt(report.rows.length,0)],['Average temperature',finite(report.stats?.target_temperature_avg)?fmt(report.stats.target_temperature_avg,1)+' deg C':'—']];
  measurements.filter(([,value])=>hasValue(value)).forEach(([label,value],index)=>{const py=y+10+index*8;text(label,rightX+5,py,7,false,muted);text(value,W-M-2,py,7,true,ink,{align:'right'});doc.setDrawColor(...line);doc.line(rightX+4,py+3,W-M,py+3);});
  const lastY=y+53;wrapped('Only covered intervals contribute to estimated energy. Detailed readings are available in Export Excel.',M,lastY,C,6.8);
  const reportIndex=appendAnalysisPdf(doc,report,data),futurePage=report.futureCost?doc.internal.getNumberOfPages()+1:null;
  root.EcoTrackFutureCost?.appendPdf(doc,report.futureCost);
  doc.setPage(1);doc.setFillColor(...pale);doc.rect(0,0,W,70,'F');doc.setFillColor(...green);doc.rect(0,0,W,5,'F');
  text('EcoTrack',M,25,17,true,green);text('MONITORING REPORT',W-M,25,8,true,muted,{align:'right'});
  text('AC Energy Forecast Report',M,48,25,true);text('Combined and Individual AC Controller Reports',M,60,11,false,muted);
  const selectedCount=reportIndex.devicePages.length;
  doc.autoTable({startY:82,margin:{left:M,right:M,top:25,bottom:35},theme:'plain',styles:{font:'helvetica',fontSize:10,cellPadding:4,textColor:ink,overflow:'linebreak'},columnStyles:{0:{cellWidth:65,fontStyle:'bold',textColor:muted}},body:[['Selected AC scope',report.scope],['Observation period',report.date+' | '+report.time+' | UTC+08:00'],['Devices / recorded observations',selectedCount+' selected devices / '+report.rows.length+' readings'],['Tariff / utility provider',tariffDetails.join(' | ')],['Generated',stamp(report.generated)]].filter(([,value])=>hasValue(value)).map(row=>row.map(safe))});
  wrapped('Selected monitoring history, recorded rules and conditional AC energy estimates. The report contents and page guide follow on the next page.',M,doc.lastAutoTable.finalY+12,C,9);
  doc.setPage(2);text('EcoTrack',M,21,14,true,green);text('Report contents',M,39,23,true);text('Guide to the combined analysis, recorded evidence and individual AC reports',M,49,10,false,muted);
  const firstDevice=reportIndex.devicePages[0]?.page,lastDevice=reportIndex.devicePages.at(-1)?.page;
  doc.autoTable({startY:62,margin:{left:M,right:M,top:25,bottom:23},theme:'striped',styles:{font:'helvetica',fontSize:10,cellPadding:4,textColor:ink},headStyles:{fillColor:ink,textColor:[255,255,255]},head:[['Report section','Starts on page']],body:[['Combined device report','3'],['Rules Management and temperature violations',String(reportIndex.rulesPage)],['Individual reports for '+selectedCount+' AC controllers',firstDevice?String(firstDevice)+(lastDevice!==firstDevice?' - '+lastDevice:''):'No selected devices'],['AC future-cost plan',futurePage?String(futurePage):'No future plan selected']]});
  wrapped('The PDF presents findings and recent evidence. Excel supplies the complete sortable datasets, interval calculations, saved rule settings and full violation history.',M,doc.lastAutoTable.finalY+9,C,8);
  const count=doc.internal.getNumberOfPages();
  for(let page=1;page<=count;page++){doc.setPage(page);doc.setDrawColor(...line);doc.setLineWidth(.2);doc.line(M,H-14,W-M,H-14);text('Experimental energy estimates from recorded AC settings.',M,H-9,6.5,false,muted);text('EcoTrack | '+page+' / '+count,W-M,H-9,6.5,false,muted,{align:'right'});}
  doc.setProperties({title:'EcoTrack AC Energy Report',subject:report.date+' - '+report.scope,author:'EcoTrack',creator:'EcoTrack'});return doc;
 }
 root.EcoTrackSensorReports=Object.freeze({pdf,excel});
})(window);
