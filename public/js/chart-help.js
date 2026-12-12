(function(root){
  'use strict';
  const esc=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function markup(title,text){return '<details class="chart-info"><summary aria-label="About '+esc(title)+'"><span aria-hidden="true">i</span></summary><div class="chart-info-body"><strong>'+esc(title)+'</strong><p>'+esc(text)+'</p></div></details>';}
  root.EcoTrackChartHelp={markup};
  function close(except){root.document?.querySelectorAll('.chart-info[open]').forEach(item=>{if(item!==except)item.open=false;});}
  function position(details) {
    const button=details.querySelector('summary'),body=details.querySelector('.chart-info-body');if(!button||!body)return;
    const rect=button.getBoundingClientRect(),padding=16,panel=details.closest('.forecast-panel,.fc-panel')?.getBoundingClientRect();
    body.style.width=Math.min(320,root.innerWidth-padding*2,panel?panel.width-padding*2:320)+'px';
    const left=Math.max(padding,panel?panel.left+padding:padding),right=Math.min(root.innerWidth-padding,panel?panel.right-padding:root.innerWidth-padding);
    body.style.left=Math.max(left,Math.min(rect.left,right-body.offsetWidth))+'px';
    body.style.top=Math.max(padding,rect.bottom+8+body.offsetHeight<=root.innerHeight-padding?rect.bottom+8:rect.top-body.offsetHeight-8)+'px';
  }
  root.document?.addEventListener('toggle',event=>{
    const details=event.target;if(!details.matches?.('.chart-info[open]'))return;
    close(details);position(details);
  },true);
  root.document?.addEventListener('click',event=>{if(!event.target.closest('.chart-info'))close();});
  root.document?.addEventListener('keydown',event=>{if(event.key!=='Escape')return;const details=root.document.querySelector('.chart-info[open]');if(details){details.open=false;details.querySelector('summary').focus();event.preventDefault();}});
  const reposition=()=>root.document?.querySelectorAll('.chart-info[open]').forEach(position);
  root.addEventListener?.('resize',reposition);
  root.document?.addEventListener('scroll',event=>{if(!event.target.closest?.('.chart-info-body'))reposition();},true);
})(typeof window==='undefined'?globalThis:window);
