/* Local, per-AC budget alerts from covered model output. Never writes telemetry. */
(function(root) {
  'use strict';
  const names={extra_trees:'Extra Trees',random_forest:'Random Forest',xgboost:'XGBoost'};
  const finite=value=>typeof value==='number'&&Number.isFinite(value);
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const number=value=>finite(value)?value.toLocaleString('en-US',{maximumFractionDigits:3}):'—';
  const money=value=>finite(value)?'₱'+value.toLocaleString('en-PH',{minimumFractionDigits:2,maximumFractionDigits:2}):'—';
  function evaluate(energy, devices, threshold=80, budget=0, costBudget=0, tariff=null) {
    const groups=new Map(),seen=new Set();
    for(const device of devices||[])if(device.aircon_id&&!groups.has(String(device.aircon_id)))groups.set(String(device.aircon_id),{id:String(device.aircon_id),name:device.aircon_name||device.name||'AC name unavailable',kwh:null,seconds:0,historical:false});
    if(energy?.available===true)for(const item of energy.devices||[]) {
      const key=JSON.stringify([item.node_id,item.aircon_id]);
      if(!item.aircon_id||!item.node_id||seen.has(key)||!finite(item.energy_kwh)||item.energy_kwh<0||!finite(item.estimated_seconds)||item.estimated_seconds<=0)continue;
      seen.add(key);const id=String(item.aircon_id);
      // The response already follows the selected history filters. Retired ACs
      // keep their recorded identity instead of inheriting a current assignment.
      if(!groups.has(id))groups.set(id,{id,name:item.aircon_name||'AC name unavailable',kwh:null,seconds:0,historical:true});
      const group=groups.get(id);
      group.kwh=(group.kwh??0)+item.energy_kwh;group.seconds+=item.estimated_seconds;
    }
    const level=(value,limit)=>value===null?'unknown':!finite(limit)||limit<=0?'unset':value>=limit?'exceeded':value>=limit*threshold/100?'warning':'below';
    const percent=(value,limit)=>value===null||!finite(limit)||limit<=0?null:value/limit*100;
    return [...groups.values()].map(item=>{
      const cost=item.kwh!==null&&finite(tariff)&&tariff>=0?item.kwh*tariff:null;
      const energyLevel=level(item.kwh,budget),costLevel=level(cost,costBudget);
      const applied=[...(budget>0?[energyLevel]:[]),...(costBudget>0?[costLevel]:[])];
      return {...item,cost,percent:percent(item.kwh,budget),costPercent:percent(cost,costBudget),energyLevel,costLevel,
        level:item.kwh===null?'unknown':!applied.length?'unset':['exceeded','warning','below','unknown'].find(value=>applied.includes(value))||'unset'};
    });
  }
  function alertKey(filters, ac, threshold, level, budget=0, metric='energy',costBudget=0,tariff=null) {
    return JSON.stringify([filters.from,filters.to,filters.start_time||'',filters.end_time||'',filters.model||'extra_trees',ac,metric,metric==='cost'?costBudget:budget,metric==='cost'?tariff:null,threshold,level]);
  }
  let snapshot=null,settings={enabled:false,threshold:80,budget:0,costBudget:0},scope=null,ledger={},memory=new Set();
  const $=id=>root.document?.getElementById(id);
  function accountScope() {
    try { const user=JSON.parse(root.localStorage.getItem('ecoTrack_profile_user')||'{}');return JSON.stringify([user.id||'local',root.ECOTRACK_CONFIG?.backendUrl||root.electron?.env?.BACKEND_URL||'localhost:5000']); }catch(_){return 'local';}
  }
  function storageKey(kind){return 'ecoTrackEnergyBudget:'+kind+':'+scope;}
  function readScope() {
    const next=accountScope();if(scope===next)return;
    scope=next;settings={enabled:false,threshold:80,budget:0,costBudget:0};ledger={};memory=new Set();if($('budgetAlertToast'))$('budgetAlertToast').hidden=true;
    try {const saved=JSON.parse(root.localStorage.getItem(storageKey('settings'))||'null');if(saved&&finite(saved.threshold)&&saved.threshold>0&&saved.threshold<=100){const budget=finite(saved.budget)&&saved.budget>=0?saved.budget:0,costBudget=finite(saved.costBudget)&&saved.costBudget>=0?saved.costBudget:0;settings={enabled:saved.enabled===true&&(budget>0||costBudget>0),threshold:saved.threshold,budget,costBudget};}const events=JSON.parse(root.localStorage.getItem(storageKey('alerts'))||'{}');if(events&&typeof events==='object'&&!Array.isArray(events))ledger=events;}catch(_){}
    if($('budgetEnabled')){$('budgetEnabled').checked=settings.enabled;$('budgetThreshold').value=settings.threshold;$('budgetAmount').value=settings.budget;$('budgetCostAmount').value=settings.costBudget;}
    if($('budgetLimitDisplay'))$('budgetLimitDisplay').textContent=number(settings.budget);
    if($('budgetCostDisplay'))$('budgetCostDisplay').textContent=money(settings.costBudget);
  }
  function notify(item, key, metric, level) {
    if((root.EcoTrackAccountStorage || root.localStorage).getItem('ecoTrack_notifications_enabled')==='false')return;
    if(ledger[key]||memory.has(key))return;
    memory.add(key);ledger[key]=Date.now();
    try {ledger=Object.fromEntries(Object.entries(ledger).sort((a,b)=>b[1]-a[1]).slice(0,500));root.localStorage.setItem(storageKey('alerts'),JSON.stringify(ledger));}catch(_){}
    const filters=snapshot.filters;
    const limit=metric==='cost'?settings.costBudget:settings.budget,format=metric==='cost'?money:value=>number(value)+' kWh';
    const message=item.name+': '+format(metric==='cost'?item.cost:item.kwh)+' for the selected period. '+(level==='exceeded'?format(limit)+' budget reached.':settings.threshold+'% warning reached ('+format(limit*settings.threshold/100)+').')+' Model: '+(names[filters.model]||'Extra Trees')+'.';
    const toast=$('budgetAlertToast');toast.hidden=false;$('budgetAlertMessage').textContent=message;
    if((root.EcoTrackAccountStorage || root.localStorage).getItem('ecoTrack_notifications_enabled')!=='false'&&root.electron?.invoke) {
      const localDate=new Date(Date.parse(filters.from)+8*3600000).toISOString().slice(0,10);
      const id='energy-budget:'+encodeURIComponent(JSON.stringify({date:localDate,period:snapshot.period,model:filters.model||'extra_trees'}));
      Promise.resolve(root.electron.invoke('system-notification-show',{title:'AC '+(metric==='cost'?'cost':'energy')+' budget '+(level==='exceeded'?'reached':'warning'),body:message,context:{id,control_name:item.name,message}})).catch(()=>{});
    }
  }
  function meter(item,metric) {
    const cost=metric==='cost',limit=cost?settings.costBudget:settings.budget,value=cost?item.cost:item.kwh,percent=cost?item.costPercent:item.percent,level=cost?item.costLevel:item.energyLevel,title=cost?'Cost':'Energy';
    if(limit===0)return '<small>'+title+' limit off</small>';
    const label=title+': '+(value===null?'unavailable':number(percent)+'% of '+(cost?money(limit):number(limit)+' kWh'));
    return '<div class="budget-meter" data-level="'+level+'"><span class="budget-progress"'+(percent===null?' aria-label="'+title+' unavailable"':' role="progressbar" aria-label="'+esc(item.name)+' '+title.toLowerCase()+' budget used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+Math.min(100,percent)+'" aria-valuetext="'+esc(label)+'"')+'><i style="width:'+(percent===null?0:Math.min(100,percent))+'%"></i></span><small>'+esc(label)+'</small></div>';
  }
  function render() {
    if(!$('energyBudgetRows'))return;
    readScope();
    $('budgetLimitDisplay').textContent=number(settings.budget);
    $('budgetCostDisplay').textContent=money(settings.costBudget);
    const warnings=[...(settings.budget>0?[number(settings.budget*settings.threshold/100)+' kWh']:[]),...(settings.costBudget>0?[money(settings.costBudget*settings.threshold/100)]:[])];
    $('budgetAppliedState').textContent=!warnings.length?'Budget off':settings.enabled?'Warn at '+warnings.join(' or '):'Alerts off';
    if(!snapshot)return;
    const rows=evaluate(snapshot.energy,snapshot.devices,settings.threshold,settings.budget,settings.costBudget,snapshot.tariff),filters=snapshot.filters||{};
    const label=value=>new Date(value).toLocaleDateString('en-SG',{timeZone:'Asia/Singapore',day:'numeric',month:'short',year:'numeric'});
    const valid=Number.isFinite(Date.parse(filters.from))&&Number.isFinite(Date.parse(filters.to));
    $('energyBudgetScope').textContent=valid?label(filters.from)+' – '+label(Date.parse(filters.to)-1)+' · '+(filters.start_time||'00:00')+' to '+(filters.end_time||'24:00')+' · '+(names[filters.model]||'Extra Trees'):'Choose an observation period';
    $('budgetDataState').textContent=(snapshot.fresh?'Selected model · covered history only':'Updating history · new alerts paused')+(finite(snapshot.tariff)&&snapshot.tariff>=0?' · '+money(snapshot.tariff)+' / kWh':' · Set a tariff to show cost');
    const labels={unknown:'No covered data',unset:'Set a budget',below:'Within budget',warning:'Warning reached',exceeded:'Budget reached'};
    $('energyBudgetRows').innerHTML=rows.length?rows.map(item=>{
      const status=item.kwh===null?'No covered data':!warnings.length?'Set a budget':[
        ...(settings.budget>0?['Energy: '+labels[item.energyLevel]]:[]),
        ...(settings.costBudget>0?['Cost: '+(item.cost===null?'Set tariff':labels[item.costLevel])]:[])
      ].join(' · ');
      return '<tr data-budget-level="'+item.level+'"><th scope="row">'+esc(item.name)+(item.historical?'<small>Historical records</small>':'')+'</th><td>'+number(item.kwh)+(item.kwh===null?'':' kWh')+'</td><td>'+money(item.cost)+'</td><td>'+meter(item,'energy')+meter(item,'cost')+'</td><td><span class="budget-status">'+esc(status)+'</span></td></tr>';
    }).join(''):'<tr><td colspan="5">No AC units in this selection.</td></tr>';
    if(settings.enabled&&snapshot.fresh===true&&valid)for(const row of rows)for(const metric of ['energy','cost']) {
      const level=metric==='cost'?row.costLevel:row.energyLevel,limit=metric==='cost'?settings.costBudget:settings.budget;
      if(limit>0&&['warning','exceeded'].includes(level))notify(row,alertKey(filters,row.id,settings.threshold,level,settings.budget,metric,settings.costBudget,snapshot.tariff),metric,level);
    }
  }
  function mount() {
    if(!$('energyBudgetForm'))return;readScope();
    const validate=()=>{$('budgetAmount').setCustomValidity($('budgetEnabled').checked&&Number($('budgetAmount').value)===0&&Number($('budgetCostAmount').value)===0?'Enter a kWh or peso budget above 0 to enable alerts.':'');};
    $('budgetAmount').addEventListener('input',validate);$('budgetCostAmount').addEventListener('input',validate);$('budgetEnabled').addEventListener('change',validate);
    $('energyBudgetForm').addEventListener('submit',event=>{
      event.preventDefault();validate();if(!$('energyBudgetForm').reportValidity())return;
      readScope();const threshold=Number($('budgetThreshold').value),budget=Number($('budgetAmount').value),costBudget=Number($('budgetCostAmount').value);if(!finite(threshold)||threshold<=0||threshold>100||!finite(budget)||budget<0||!finite(costBudget)||costBudget<0)return;
      settings={enabled:$('budgetEnabled').checked&&(budget>0||costBudget>0),threshold,budget,costBudget};
      try {root.localStorage.setItem(storageKey('settings'),JSON.stringify(settings));$('budgetSaveStatus').textContent='Saved on this computer';}catch(_){$('budgetSaveStatus').textContent='Applied for this page only';}
      if($('budgetAlertToast'))$('budgetAlertToast').hidden=true;
      render();
    });
    $('budgetDismissAlert').addEventListener('click',()=>{$('budgetAlertToast').hidden=true;});
    root.addEventListener('storage',event=>{if(event.key==='ecoTrack_profile_user'){scope=null;snapshot=null;readScope();$('energyBudgetRows').innerHTML='<tr><td colspan="5">Refresh AC data for this account.</td></tr>';return;}if(!event.key||event.key.includes('ecoTrackEnergyBudget:')){scope=null;render();}});
    render();
  }
  function update(value){snapshot=value;render();}
  const api={evaluate,alertKey,mount,update};if(typeof module==='object'&&module.exports)module.exports=api;if(root)root.EcoTrackEnergyBudget=Object.freeze(api);
})(typeof window==='undefined'?globalThis:window);
