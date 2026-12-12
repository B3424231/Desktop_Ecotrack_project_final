/* Conditional future cost plans. No command dispatch, telemetry writes, or fabricated measurements. */
(function (root) {
  'use strict';
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const copy = value => JSON.parse(JSON.stringify(value));
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const number = (value, digits = 2) => finite(value) ? value.toLocaleString('en-US', {maximumFractionDigits:digits}) : '—';
  const money = value => finite(value) ? '₱' + value.toLocaleString('en-US', {minimumFractionDigits:2,maximumFractionDigits:2}) : '—';
  const today = (now = Date.now()) => new Date(now + 8 * 3600000).toISOString().slice(0,10);
  function dateValue(key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key || '')) throw Error('Choose valid future dates.');
    const date = new Date(key + 'T00:00:00Z');
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== key) throw Error('Choose valid future dates.');
    return date;
  }
  function addDays(key, count) { const date = dateValue(key); date.setUTCDate(date.getUTCDate() + count); return date.toISOString().slice(0,10); }
  function periodRange(period, now = Date.now()) {
    const current = today(now), next = addDays(current,1);
    if (period === 'tomorrow') return {from:next,to:next};
    if (period === 'week') return {from:next,to:addDays(next,6)};
    if (period === 'month') {
      const date = dateValue(current); date.setUTCDate(1); date.setUTCMonth(date.getUTCMonth()+1);
      const from = date.toISOString().slice(0,10); date.setUTCMonth(date.getUTCMonth()+1); date.setUTCDate(0);
      return {from,to:date.toISOString().slice(0,10)};
    }
    throw Error('Choose a forecast period.');
  }
  function planDays(plan, now = Date.now()) {
    const from = dateValue(plan.from), to = dateValue(plan.to);
    if (plan.from <= today(now) || to < from || (to-from)/86400000 > 365) throw Error('Choose a future range of up to 366 days.');
    if (plan.hours === '' || plan.hours == null || typeof plan.hours === 'boolean' || !Number.isFinite(Number(plan.hours)) || Number(plan.hours)<0 || Number(plan.hours)>24) throw Error('Enter planned AC hours per day, from 0 to 24.');
    if (!['everyday','weekdays','weekends'].includes(plan.days)) throw Error('Choose operating days.');
    const rows = [];
    for (let date=plan.from;date<=plan.to;date=addDays(date,1)) {
      const weekday = dateValue(date).getUTCDay(), weekend = weekday===0 || weekday===6;
      rows.push({date,hours:(plan.days==='everyday' || (plan.days==='weekdays' ? !weekend : weekend)) ? Number(plan.hours) : 0});
    }
    return rows;
  }
  async function calculate(plan, context, options = {}) {
    const days = planDays(plan,options.now), source = context.source;
    if (!['sensor','controller'].includes(source)) throw Error('The forecast data source is unavailable.');
    const devices = (context.devices || []).filter(device => !plan.device || device.id===plan.device);
    if (!devices.length) throw Error('No AC units match this selection. Refresh the page or choose another device.');
    const ids = new Set();
    for (const device of devices) { if (!device.id || ids.has(device.id)) throw Error('Device identities are ambiguous. Refresh the page.'); ids.add(device.id); }
    const plannedHours = days.reduce((sum,day)=>sum+day.hours,0), outcomes = new Array(devices.length), cache = new Map(); let next=0;
    await Promise.all(Array.from({length:Math.min(3,devices.length)},async()=>{
      while(next<devices.length) {
        const index=next++,device=devices[index];
        if (options.signal?.aborted) throw new DOMException('Cancelled','AbortError');
        let rate=null,reason=device.reason || null,settings=null,model=null,coverage=null;
        try {
          if (source==='sensor') {
            if (finite(device.referenceKwh) && device.referenceKwh>=0 && finite(device.referenceSeconds) && device.referenceSeconds>0) {
              rate=device.referenceKwh/(device.referenceSeconds/3600);coverage=device.referenceSeconds/3600;model=device.referenceModel || 'Recorded model-history average';reason=null;
            } else throw Error(reason || 'No covered sensor estimate in the selected observation period.');
          } else {
            settings={...device.settings};
            if (plan.target!=null && plan.target!=='') { delete settings.setpoint_c;delete settings.temperature;settings.temp=Number(plan.target); }
            if (plan.mode) { delete settings.operating_mode;settings.mode=plan.mode; }
            if (plan.fan) { delete settings.fan_command;settings.fan=plan.fan; }
            if (typeof context.predict!=='function') throw Error('The controller prediction service is unavailable.');
            const key=JSON.stringify(settings);
            if (!cache.has(key)) cache.set(key,Promise.resolve().then(()=>context.predict(settings,{signal:options.signal,model:context.modelId})));
            const prediction=await cache.get(key);
            if (!finite(prediction.kwh) || prediction.kwh<0 || prediction.output_unit!=='kWh' || prediction.horizon_hours!==1) throw Error('The model did not return a one-hour energy estimate.');
            if(context.modelId&&prediction.model&&context.modelId!==prediction.model)throw Error('The service did not return the selected model. Reload the backend and retry.');
            rate=prediction.kwh;model=({extra_trees:'Extra Trees',random_forest:'Random Forest',xgboost:'XGBoost'})[prediction.model || context.modelId] || 'Extra Trees';settings=prediction.settings || settings;reason=null;
          }
        } catch(error) { if (options.signal?.aborted) throw error;reason=error.message; }
        outcomes[index]={id:device.id,name:device.name,rate,settings,model,coverage,reason,kwh:plannedHours===0?0:finite(rate)?rate*plannedHours:null};
      }
    }));
    const complete=outcomes.every(device=>finite(device.kwh));
    const tariff=finite(context.tariff) && context.tariff>=0 ? context.tariff : null;
    const rows=days.map(day=>{ const energy=day.hours===0?0:complete?outcomes.reduce((sum,device)=>sum+device.rate*day.hours,0):null;return {...day,kwh:energy,cost:energy!==null && tariff!==null?energy*tariff:null}; });
    const kwh=complete?rows.reduce((sum,row)=>sum+row.kwh,0):null;
    return {source,available:complete,from:plan.from,to:plan.to,scope:plan.device?devices[0].name:context.scope || 'Selected AC units',hoursPerDay:Number(plan.hours),operatingDays:plan.days,
      plannedUnitHours:plannedHours*devices.length,deviceCount:devices.length,tariff,kwh,cost:kwh!==null && tariff!==null?kwh*tariff:null,rows,devices:outcomes,
      model:context.modelId || 'extra_trees',reference:context.reference || '',generated:new Date().toISOString(),basis:source==='sensor'?(context.basis || 'Historical modeled draw held constant over planned AC hours'):'One-hour '+({extra_trees:'Extra Trees',random_forest:'Random Forest',xgboost:'XGBoost'}[context.modelId] || 'control-model')+' estimate scaled by planned AC hours',
      limitation:source==='sensor'?(context.limitation || 'Conditional projection from covered sensor history; future temperatures and consumption are not forecast by the sensor model.'):'Conditional reference-model projection; planned hours do not confirm future AC operation.',
      reason:complete?(tariff===null?'Set the electricity tariff to estimate cost.':''):outcomes.filter(device=>device.reason).map(device=>device.name+': '+device.reason).join(' ')};
  }
  function sensorDevices(nodes, energy) {
    const grouped=new Map();
    for(const node of nodes || []) {
      const key=node.aircon_id || node.id;
      if (!grouped.has(key)) grouped.set(key,{id:key,name:node.aircon_name || node.name,referenceKwh:0,referenceSeconds:0,referenceModel:energy?.model==='extra_trees'?'Extra Trees · recorded AC settings':null,missing:false});
      const identities = [node.id,node.monitoring_id,node.cloud_node_id].filter(Boolean);
      const item=grouped.get(key),reading=energy?.available && (energy.devices || []).find(device=>identities.includes(device.node_id) && device.aircon_id===node.aircon_id);
      if (reading && finite(reading.energy_kwh) && reading.energy_kwh>=0 && finite(reading.estimated_seconds) && reading.estimated_seconds>0) {
        item.referenceKwh+=reading.energy_kwh;item.referenceSeconds+=reading.estimated_seconds;
      } else item.missing=true;
    }
    return [...grouped.values()].map(item=>item.referenceSeconds>0 ? item : {...item,referenceKwh:null,referenceSeconds:null,reason:'No eligible model coverage in the selected history.'});
  }
  let adapter=null,draft=null,touched=false,panel=null,version=0,timer=null,abort=null,last=null,contextKey=null,forecastChart=null,comparisonChart=null;
  function destroyChart(){forecastChart?.destroy();forecastChart=null;comparisonChart?.destroy();comparisonChart=null;}
  const $=id=>root.document?.getElementById(id);
  const mounted=()=>!!panel?.isConnected;
  const newPlan=()=>({period:'week',...periodRange('week'),device:'',hours:'',days:'everyday',target:'',mode:'',fan:''});
  function readPlan() {
    return {...draft,device:$('futureDevice').value,from:$('futureFrom').value,to:$('futureTo').value,hours:$('futureHours').value,days:$('futureDays').value,target:$('futureTarget')?.value ?? '',mode:$('futureMode')?.value ?? '',fan:$('futureFan')?.value ?? ''};
  }
  function context() { const data=adapter.context();return {...data,source:adapter.source}; }
  const energyIcon='<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13 2-9 12h7l-1 8 10-12h-7l1-8Z"/></svg>';
  function resetResult(message, empty = false) {
    destroyChart();
    last=null;
    if (!$('futureResult')) return;
    $('futureResult').setAttribute('aria-busy','false');
    $('futureResult').innerHTML='<div class="fc-state'+(empty?'':' fc-state-notice')+'"><span class="fc-state-icon" aria-hidden="true">'+(empty?energyIcon:'!')+'</span><h3>'+(empty?'Plan your energy use':'Check your forecast details')+'</h3><p>'+esc(message)+'</p>'+(empty?'<small>Your results will appear here automatically.</small>':'')+'</div>';
    $('futureResultStatus').textContent=empty?'Enter planned hours':'Check inputs';
    $('futurePdfNote').textContent='Results will be included in the page’s PDF and Excel exports.';
  }
  function prepareUpdate() {
    destroyChart();
    try { planDays(draft); }
    catch(error) { resetResult(error.message,draft.hours==='' && /planned AC hours/.test(error.message));return false; }
    last=null;
    $('futureResult').setAttribute('aria-busy','true');
    $('futureResultStatus').textContent='Calculating…';
    $('futureResult').innerHTML='<div class="fc-state fc-state-loading"><span class="fc-spinner" aria-hidden="true"></span><h3>Generating energy forecast…</h3><p>Please wait while we estimate energy use and cost for your planned AC operation.</p><small>Results will appear here when ready.</small></div>';
    $('futurePdfNote').textContent='Your forecast is being calculated.';
    return true;
  }
  function renderResult(result) {
    const dailyOpen = $('futureResult').querySelector('.fc-daily')?.open;
    const modelsOpen = $('futureResult').querySelector('.fc-model-comparison')?.open;
    destroyChart();
    last=result;
    $('futureResult').dataset.model=result.model;
    $('futureResultStatus').textContent=result.available?'Prediction ready':'Inputs unavailable';
    const cells=[['PREDICTED ENERGY',number(result.kwh,3)+' kWh'],['PROJECTED COST',money(result.cost)],['PLANNED AC UNIT-HOURS',number(result.plannedUnitHours,2)+' hrs'],['AC UNITS INCLUDED',result.deviceCount]];
    const max=Math.max(1,...result.rows.map(row=>row.kwh || 0)),stride=Math.max(1,Math.ceil(result.rows.length/31));
    const bars=result.rows.filter((_,index)=>index%stride===0).map(row=>'<div class="fc-bar-column"><span>'+esc(number(row.kwh,2))+'</span><i style="height:'+Math.max(0,(row.kwh || 0)/max*110)+'px"></i><small>'+esc(row.date.slice(5))+'</small></div>').join('');
    $('futureResult').innerHTML='<p class="fc-result-range">'+esc(result.from)+' → '+esc(result.to)+' · '+esc(result.scope)+'</p><div class="fc-kpis">'+cells.map(([label,value])=>'<section><small>'+label+'</small><strong>'+esc(value)+'</strong></section>').join('')+'</div>'+
      '<p class="fc-basis">'+esc(({extra_trees:'Extra Trees',random_forest:'Random Forest',xgboost:'XGBoost'})[result.model] || result.basis)+' · '+number(result.hoursPerDay)+' hours / day</p>'+
      (result.reason?'<p class="fc-message" role="status">'+esc(result.reason)+'</p>':'')+
      '<details class="fc-panel fc-daily"><summary>Daily planned use</summary><div class="fc-results-grid"><section class="fc-panel"><div class="fc-panel-heading"><h3>Forecast Energy</h3>'+(root.EcoTrackChartHelp?.markup('Forecast energy','Compare predicted kWh for each planned day. Bars use your selected model, AC settings and hours. Hover for values. Planned use is separate from recorded usage.')||'')+'</div>'+(result.available?'<div class="fc-chart" role="img" aria-label="Projected energy by date, in kWh">'+(typeof root.Chart==='function'?'<canvas id="futureEnergyChart" aria-label="Projected daily energy in kWh"></canvas>':bars)+'</div>':'<div class="fc-empty">No complete prediction available</div>')+'</section>'+
      '<section class="fc-panel"><div class="fc-panel-heading"><h3>Daily Cost Breakdown</h3>'+(root.EcoTrackChartHelp?.markup('Daily cost breakdown','Check each day’s planned hours, energy and cost. Hours apply to each AC. Cost = predicted kWh × tariff. A dash means a required input is missing.')||'')+'</div><div class="fc-table-scroll" tabindex="0" role="region" aria-label="Daily future cost breakdown"><table><thead><tr><th>Date</th><th>Planned hours / AC</th><th>Energy</th><th>Cost</th></tr></thead><tbody>'+result.rows.map(row=>'<tr><td>'+row.date+'</td><td>'+number(row.hours)+'</td><td>'+number(row.kwh,3)+' kWh</td><td>'+money(row.cost)+'</td></tr>').join('')+'</tbody><tfoot><tr><th>Total</th><td></td><th>'+number(result.kwh,3)+' kWh</th><th>'+money(result.cost)+'</th></tr></tfoot></table></div></section></div></details>';
    $('futureResult').querySelector('.fc-daily').open=Boolean(dailyOpen);
    if(result.available&&typeof root.Chart==='function') {
      const color=root.document.documentElement.classList.contains('dark')?'#94a3b8':'#64748b';
      forecastChart=new root.Chart($('futureEnergyChart'),{type:'bar',data:{labels:result.rows.map(row=>row.date),datasets:[{label:'Projected energy (kWh)',data:result.rows.map(row=>row.kwh),backgroundColor:'#10b981',borderRadius:4}]},options:{responsive:true,maintainAspectRatio:false,animation:false,plugins:{legend:{display:false}},scales:{x:{ticks:{color,maxTicksLimit:7,maxRotation:0,minRotation:0,callback:function(value){return String(this.getLabelForValue(value)).slice(5);}},grid:{display:false}},y:{beginAtZero:true,ticks:{color},title:{display:true,text:'kWh',color},grid:{color:'#64748b22'}}}}});
    }
    if(result.available&&adapter.source==='controller'&&typeof root.Chart==='function')void compareModels(version,abort.signal,modelsOpen);
    $('futurePdfNote').textContent='Included in PDF and Excel exports · '+(result.available?'Planned-use projection':'Unavailable inputs are identified');
  }
  async function compareModels(request,signal,open) {
    const host=root.document.createElement('details');host.className='fc-panel fc-model-comparison';host.open=Boolean(open);
    host.innerHTML='<summary>Advanced model comparison</summary><div class="fc-panel-heading"><h3>Forecast by model</h3>'+(root.EcoTrackChartHelp?.markup('Forecast by model','Compare the three models using identical ACs, settings and hours. Each bar shows predicted kWh. A missing bar means that model is unavailable; it does not mean zero.')||'')+'</div><div class="fc-comparison-chart"><canvas id="modelComparisonChart" aria-label="Future energy by prediction model"></canvas></div><p class="fc-help" id="modelComparisonStatus" role="status">Comparing models…</p>';
    $('futureResult').append(host);
    const data=context(),plan=copy(draft),models=['extra_trees','random_forest','xgboost'];
    const values=await Promise.all(models.map(async model=>{try{return await calculate(plan,{...data,modelId:model},{signal});}catch(error){return {available:false,kwh:null,reason:error.message};}}));
    if(signal.aborted||request!==version||!host.isConnected)return;
    const color=root.document.documentElement.classList.contains('dark')?'#94a3b8':'#64748b';
    comparisonChart=new root.Chart($('modelComparisonChart'),{type:'bar',data:{labels:['Extra Trees','Random Forest','XGBoost'],datasets:[{label:'Energy (kWh)',data:values.map(row=>row.available?row.kwh:null),backgroundColor:['#10b981','#38bdf8','#a78bfa'],borderRadius:5,maxBarThickness:90}]},options:{responsive:true,maintainAspectRatio:false,animation:false,plugins:{legend:{display:false}},scales:{x:{ticks:{color},grid:{display:false}},y:{beginAtZero:true,ticks:{color},title:{display:true,text:'kWh',color},grid:{color:'#64748b22'}}}}});
    $('modelComparisonStatus').textContent=values.every(row=>row.available)?'Same plan · three models':models.filter((_,i)=>!values[i].available).join(', ')+': unavailable';
  }
  async function update() {
    clearTimeout(timer);abort?.abort();abort=new AbortController();const signal=abort.signal,request=++version;
    if (!mounted()) return;
    draft=readPlan();const data=context();contextKey=JSON.stringify(data);if(!prepareUpdate())return;
    try {
      const result=await calculate(copy(draft),data,{signal});
      if (request===version && mounted() && !signal.aborted) renderResult(result);
    } catch(error) { if (request===version && mounted() && !signal.aborted) resetResult(error.message); }
    finally { if (request===version && $('futureResult')) $('futureResult').setAttribute('aria-busy','false'); }
  }
  function scheduleUpdate() { draft=readPlan();last=null;abort?.abort();++version;clearTimeout(timer);if(prepareUpdate())timer=setTimeout(update,350); }
  function changed() { touched=true;scheduleUpdate(); }
  function suspend() { clearTimeout(timer);abort?.abort();++version;contextKey=null;destroyChart(); }
  function reset() { suspend();draft=newPlan();touched=false;last=null;mount();$('futureHours')?.focus({preventScroll:true}); }
  function deviceOptions(data) {
    return '<option value="">All selected AC units</option>'+data.devices.map(device=>'<option value="'+esc(device.id)+'" '+(device.id===draft.device?'selected':'')+'>'+esc(device.name)+'</option>').join('')+(draft.device && !data.devices.some(device=>device.id===draft.device)?'<option value="'+esc(draft.device)+'" selected>Selected AC unit unavailable</option>':'');
  }
  function mount() {
    if (!adapter || !$('futureCostPanel')) return;
    const data=context();if (!draft) draft=newPlan();
    panel=$('futureCostPanel');
    const control=adapter.source==='controller';
    panel.innerHTML='<div class="fc-heading"><div class="fc-title-group"><span class="fc-heading-icon" aria-hidden="true">'+energyIcon+'</span><div><span class="fc-eyebrow">LOOK AHEAD</span><h2 id="futureCostTitle">Plan future use</h2><p>Choose hours and AC settings.</p></div></div>'+
      '<div class="fc-periods" role="group" aria-label="Future period">'+[['tomorrow','Tomorrow'],['week','Next 7 days'],['month','Next month'],['custom','Custom']].map(([value,label])=>'<button type="button" data-fc-period="'+value+'" aria-pressed="'+(draft.period===value)+'">'+label+'</button>').join('')+'</div></div>'+
      '<div class="fc-workspace"><div class="fc-input-area"><div class="fc-form-heading"><h3>Plan assumptions</h3><button type="button" id="futureReset">Reset plan</button></div>'+
      '<form id="futureCostForm" class="fc-form"><label>From<input type="date" id="futureFrom" value="'+esc(draft.from)+'" min="'+addDays(today(),1)+'" required></label><label>Through<input type="date" id="futureTo" value="'+esc(draft.to)+'" min="'+addDays(today(),1)+'" required></label>'+
      '<label class="fc-field-wide">AC unit<select id="futureDevice">'+deviceOptions(data)+'</select></label>'+
      '<label>Planned AC hours / day<input id="futureHours" type="number" min="0" max="24" step="0.25" placeholder="Enter hours" value="'+esc(draft.hours)+'" required></label>'+
      '<label>Operating days<select id="futureDays">'+[['everyday','Every day'],['weekdays','Weekdays'],['weekends','Weekends']].map(([value,label])=>'<option value="'+value+'" '+(draft.days===value?'selected':'')+'>'+label+'</option>').join('')+'</select></label>'+
      (control?'<fieldset class="fc-control-settings"><legend>Planned AC settings</legend><label>Target (°C)<input id="futureTarget" type="number" min="16" max="30" step="1" placeholder="Use saved" value="'+esc(draft.target)+'"></label><label>Mode<select id="futureMode">'+[['','Use saved'],['cool','Cool'],['auto','Auto'],['heat','Heat'],['dry','Dry'],['fan','Fan']].map(([value,label])=>'<option value="'+value+'" '+(draft.mode===value?'selected':'')+'>'+label+'</option>').join('')+'</select></label><label>Fan<select id="futureFan">'+[['','Use saved'],['auto','Auto'],['low','Low'],['medium','Medium'],['high','High'],['quiet','Quiet']].map(([value,label])=>'<option value="'+value+'" '+(draft.fan===value?'selected':'')+'>'+label+'</option>').join('')+'</select></label></fieldset>':'')+
      '<label class="fc-field-wide">Electricity rate<output id="futureTariff">'+(finite(data.tariff)?money(data.tariff)+' / kWh':'Set tariff above for cost')+'</output></label></form>'+
      '<p class="fc-help">'+(control?'Uses saved settings unless changed. ':'')+'Updates automatically.</p></div>'+
      '<section class="fc-result-area" aria-labelledby="futureResultTitle"><div class="fc-result-heading"><h3 id="futureResultTitle">Your cost forecast</h3><span id="futureResultStatus" role="status">Enter planned hours</span></div><div id="futureResult" aria-live="polite"></div></section></div>'+
      '<footer><span id="futurePdfNote" role="status"></span><span>Conditional projection · future AC operation is not confirmed.</span></footer>';
    $('futureReset').addEventListener('click',reset);
    $('futureCostForm').addEventListener('submit',event=>event.preventDefault());$('futureCostForm').addEventListener('input',changed);
    panel.querySelectorAll('[data-fc-period]').forEach(button=>button.addEventListener('click',()=>{
      draft.period=button.dataset.fcPeriod;if(draft.period!=='custom'){const range=periodRange(draft.period);$('futureFrom').value=range.from;$('futureTo').value=range.to;}
      panel.querySelectorAll('[data-fc-period]').forEach(item=>item.setAttribute('aria-pressed',String(item===button)));changed();
    }));
    for(const id of ['futureFrom','futureTo']) $(id).addEventListener('input',()=>{draft.period='custom';panel.querySelectorAll('[data-fc-period]').forEach(item=>item.setAttribute('aria-pressed',String(item.dataset.fcPeriod==='custom')));});
    void update();
  }
  function open() { if(!mounted())mount();panel?.scrollIntoView({block:'start'}); }
  function configure(value) { suspend();adapter=value;mount(); }
  function notify() {
    if(mounted()){
      const value=context();if(JSON.stringify(value)===contextKey)return;
      contextKey=JSON.stringify(value);
      $('futureTariff').textContent=finite(value.tariff)?money(value.tariff)+' / kWh':'Set tariff above for cost';
      const chosen=draft.device;
      $('futureDevice').innerHTML=deviceOptions(value);
      $('futureDevice').value=chosen;scheduleUpdate();
    }
  }
  function hasPlan() { return !!(adapter && draft && touched); }
  async function capture(options = {}) {
    if (!adapter || !draft || !touched) return null;
    const plan=copy(draft),data=options.context?{...options.context,source:adapter.source}:context(),key=JSON.stringify([plan,data.source,data.devices,data.tariff,data.reference,data.modelId]);
    try {
      const result=await calculate(plan,data,{signal:options.signal});
      if (options.context ? JSON.stringify(plan)!==JSON.stringify(draft) : key!==JSON.stringify([draft,...((value)=>[value.source,value.devices,value.tariff,value.reference,value.modelId])(context())])) throw Error('The future plan changed during export. Retry the export.');
      return copy(result);
    } catch(error) {
      if (options.signal?.aborted || /changed during export/.test(error.message)) throw error;
      return {source:adapter.source,available:false,from:plan.from,to:plan.to,reason:error.message,rows:[],devices:[],limitation:'A complete future-cost plan could not be evaluated.'};
    }
  }
  function appendPdf(doc,result) {
    if (!result) return;
    const width=doc.internal.pageSize.getWidth(),height=doc.internal.pageSize.getHeight(),margin=14;
    const safe=value=>String(value ?? '—').replace(/₱/g,'PHP ').replace(/°/g,' deg ').replace(/[·•–—]/g,'-');
    const filled=value=>value!=null&&!['','—','Unavailable'].includes(value);
    const table=(head,body,startY,columnStyles={})=>{
      const records=body.filter(row=>head.length===2?filled(row[1]):row.some(filled));
      const columns=head.map((_,index)=>index).filter(index=>records.some(row=>filled(row[index])));
      if(!columns.length)return;
      doc.autoTable({head:[columns.map(index=>safe(head[index]))],body:records.map(row=>columns.map(index=>filled(row[index])?safe(row[index]):'')),startY,margin:{left:margin,right:margin,top:28,bottom:18},theme:'striped',styles:{font:'helvetica',fontSize:8.5,cellPadding:3,overflow:'linebreak'},columnStyles:columns.length===head.length?columnStyles:{},headStyles:{fillColor:[23,56,47],textColor:255},alternateRowStyles:{fillColor:[245,248,247]}});
    };
    const page=title=>{doc.addPage();doc.setFont('helvetica','bold');doc.setFontSize(17);doc.setTextColor(23,56,47);doc.text(title,margin,23);};
    const models = [...new Set((result.devices || []).map(device => device.model).filter(model => typeof model === 'string' && model.trim()).map(model => model.trim()))];
    const sourceLabel = models.length ? models.join(' / ') : 'AC energy estimate';
    page('Future Cost Projection - '+(result.source==='sensor'?'Recorded history':'Controller'));
    table(['Plan / basis','Selected value'],[['Future period',result.from+' to '+result.to],['Source',sourceLabel],['Method',result.basis || '—'],['Reference history',result.reference || 'Not applicable'],['AC scope',result.scope || '—'],['Planned hours / day',number(result.hoursPerDay)],['Operating days',result.operatingDays || '—'],['Tariff (PHP / kWh)',number(result.tariff)],['Predicted energy (kWh)',number(result.kwh,4)],['Estimated cost (PHP)',number(result.cost)],['Planned AC unit-hours',number(result.plannedUnitHours)],['AC units included',result.deviceCount ?? '—']],32);
    let y=(doc.lastAutoTable?.finalY||32)+9;
    doc.setFont('helvetica','normal');doc.setFontSize(9);doc.setTextColor(100,116,139);
    const notes=doc.splitTextToSize(safe(result.limitation||''),width-margin*2);
    if(y+notes.length*5>height-18){page('Future Cost Projection - Basis');y=34;}doc.text(notes,margin,y);
    if(result.devices?.length){
      page('Future Cost - AC Inputs and Coverage');
      const controls=settings=>{
        if(!settings)return 'Historical model inputs; see recorded history';
        const flags=[['eco','Eco'],['turbo','Turbo'],['swing','Vertical swing'],['quiet','Quiet'],['horizontal_swing','Horizontal swing'],['display','Display']];
        return ['Target: '+(settings.setpoint_c??settings.temp??settings.temperature??'Not recorded')+' C','Mode: '+(settings.operating_mode??settings.mode??'Not recorded'),'Fan: '+(settings.fan_command??settings.fan??'Not recorded'),...flags.map(([key,label])=>label+': '+(settings[key]===true?'On':settings[key]===false?'Off':'Not recorded'))].join('\n');
      };
      const columns=Object.fromEntries([.21,.18,.17,.17,.27].map((ratio,index)=>[index,{cellWidth:(width-margin*2)*ratio}]));
      table(['AC unit','Model / reference','Energy per planned hour (kWh)','Covered history (hours)','Control inputs'],result.devices.map(device=>[device.name,device.model,number(device.rate,4),result.source==='controller'?'Not applicable':number(device.coverage,3),controls(device.settings)]),33,columns);
    }
    if(result.rows?.length){page('Future Cost - Daily Breakdown');table(['Date','Planned hours / AC','Predicted energy (kWh)','Estimated cost (PHP)'],[...result.rows.map(row=>[row.date,number(row.hours),number(row.kwh,4),number(row.cost)]),['TOTAL','',number(result.kwh,4),number(result.cost)]],33);}
  }
  root.EcoTrackFutureCost=Object.freeze({configure,open,notify,suspend,capture,hasPlan,appendPdf,calculate,periodRange,planDays,sensorDevices});
})(typeof window==='undefined'?globalThis:window);
