(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EcoTrackEnergyComparison = api;
})(typeof window === 'undefined' ? null : window, function () {
  'use strict';
  function previousQuery(input, period) {
    const params = new URLSearchParams(input);
    const from = Date.parse(params.get('from')), to = Date.parse(params.get('to'));
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new Error('Invalid comparison period.');
    let start = from - (to - from);
    if (period === 'monthly') {
      const local = new Date(from + 8 * 3600000);
      start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 1, 1) - 8 * 3600000;
    }
    params.set('from', new Date(start).toISOString());
    params.set('to', new Date(from).toISOString());
    return params;
  }
  function compare(current, previous, rate) {
    const energy = row => row?.available === true && Number.isFinite(row.energy_kwh) && row.energy_kwh >= 0 ? row.energy_kwh : null;
    const currentEnergy = energy(current), previousEnergy = energy(previous);
    const usableRate = Number.isFinite(rate) && rate >= 0;
    const currentCost = currentEnergy !== null && usableRate ? currentEnergy * rate : null;
    const previousCost = previousEnergy !== null && usableRate ? previousEnergy * rate : null;
    const deltaCost = currentCost !== null && previousCost !== null ? currentCost - previousCost : null;
    const percent = deltaCost !== null && previousCost > 0 ? deltaCost / previousCost * 100 : null;
    const values = previousEnergy === null ? [] : (previous.points || []).map(point => point.energy_kwh).filter(value => Number.isFinite(value) && value >= 0);
    const previousAverage = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
    return {currentEnergy, previousEnergy, currentCost, previousCost, deltaCost, percent, previousAverage};
  }
  function showChartSummary(element, points, totalKwh, metric, rate, time, showController = false) {
    const peak = points.reduce((best, point) => Number.isFinite(point.energy_kwh) &&
      (!best || point.energy_kwh > best.energy_kwh) ? point : best, null);
    const cost = metric === 'php';
    element.hidden = !peak || !Number.isFinite(totalKwh) || (cost && !Number.isFinite(rate));
    if (element.hidden) return;
    const format = kwh => {
      const value = cost ? kwh * rate : kwh;
      const digits = value > 0 && value < .01 ? {maximumSignificantDigits:3} : {minimumFractionDigits:cost?2:0,maximumFractionDigits:cost?2:3};
      const number = value.toLocaleString('en-SG',digits);
      return cost ? '₱'+number : number+' kWh';
    };
    element.querySelector('[data-total]').textContent = format(totalKwh);
    element.querySelector('[data-peak]').textContent = [format(peak.energy_kwh), time.format(Date.parse(peak.observed_at)),
      showController && peak.controller_name].filter(Boolean).join(' · ');
  }

  function openTimeChart(dialog, selection, initialTime, metric, rate, request) {
    const find = id => dialog.querySelector('#' + id);
    const canvas = find('energyTimeChart'), status = find('energyTimeStatus'), jump = find('energyTimeJump');
    const from = Date.parse(selection.get('from')), to = Date.parse(selection.get('to'));
    const offset = 8 * 3600000;
    const localInput = timestamp => new Date(timestamp + offset).toISOString().slice(0,16);
    const format = options => new Intl.DateTimeFormat('en-SG', {timeZone:'Asia/Singapore', hourCycle:'h23', ...options});
    const date = format({day:'numeric', month:'short', year:'numeric'});
    const clock = format({hour:'2-digit', minute:'2-digit'});
    const secondsClock = format({hour:'2-digit', minute:'2-digit', second:'2-digit'});
    const scaleButtons = [...dialog.querySelectorAll('[data-seconds]')];
    const cost = metric === 'php', unit = cost ? '₱' : 'kWh';
    let seconds = 3600, anchor = Number.isFinite(initialTime) ? initialTime : from;
    let chart, pending, start, end;
    find('energyTimeTitle').textContent = cost ? 'Estimated cost by interval' : 'Estimated energy by interval';
    jump.min = localInput(from);
    jump.max = localInput(to - 1);

    async function draw() {
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      anchor = Math.max(from, Math.min(to - 1, anchor));
      const width = (seconds === 3600 ? 24 : 60) * seconds * 1000;
      const boundary = Math.floor((anchor + offset) / width) * width - offset;
      start = Math.max(boundary, from);
      end = Math.min(boundary + width, to);
      jump.value = localInput(anchor);
      find('energyTimeDescription').textContent = seconds === 1
        ? 'Each second shows estimated ' + (cost ? 'cost' : 'energy') + ' between eligible device readings. Times are UTC+08.'
        : 'Estimates use the covered portions of recorded AC intervals. Times are UTC+08.';
      find('energyTimeRange').textContent = date.format(start) + (seconds === 3600 ? '' : ' · ' + clock.format(start) + ' – ' + clock.format(end));
      find('energyTimePrevious').disabled = start <= from;
      find('energyTimeNext').disabled = end >= to;
      for (const button of scaleButtons) button.setAttribute('aria-pressed', String(Number(button.dataset.seconds) === seconds));
      chart?.destroy();
      chart = null;
      canvas.hidden = true;
      find('energyTimeSummary').hidden = true;
      find('energyTimePeakLabel').textContent = seconds === 3600 ? 'Highest hour' : seconds === 60 ? 'Highest minute' : 'Highest second';
      if (cost && !Number.isFinite(rate)) {
        status.textContent = 'Set the electricity tariff to see estimated cost.';
        return;
      }
      const params = new URLSearchParams(selection);
      params.set('from', new Date(start).toISOString());
      params.set('to', new Date(end).toISOString());
      params.set('bucket_seconds', String(seconds));
      status.textContent = 'Loading recorded intervals…';
      try {
        const result = await request('/energy?' + params, {signal:controller.signal});
        if (controller.signal.aborted || !dialog.open || !dialog.isConnected) return;
        if (!result.available) {
          status.textContent = result.code === 'CONTROL_HISTORY_UNAVAILABLE' ? 'No eligible recorded intervals in this window.' :
            result.reason || 'Energy estimates are unavailable.';
          return;
        }
        if (result.bucket_seconds !== seconds) throw new Error('Restart the local backend to load this time scale.');
        const points = result.points;
        const values = points.map(point => Number.isFinite(point.energy_kwh) ? point.energy_kwh * (cost ? rate : 1) : null);
        const time = seconds === 1 ? secondsClock : clock;
        const labels = points.map(point => time.format(Date.parse(point.observed_at)));
        showChartSummary(find('energyTimeSummary'), points, result.energy_kwh, metric, rate, time);
        const style = getComputedStyle(dialog);
        const color = style.getPropertyValue('--eco-secondary').trim();
        const stroke = cost ? '#0891b2' : '#10b981';
        status.textContent = '';
        canvas.hidden = false;
        chart = new Chart(canvas, {type:'line', data:{labels, datasets:[{label:unit, data:values,
          borderColor:stroke, backgroundColor:stroke+'20', fill:true, spanGaps:false, cubicInterpolationMode:'monotone',
          borderWidth:2.5, pointRadius:2.5, pointHoverRadius:5, pointHitRadius:8}]},
          options:{responsive:true, maintainAspectRatio:false, animation:false, events:[],
            plugins:{legend:{display:false}, tooltip:{enabled:false}},
            scales:{x:{ticks:{color,maxTicksLimit:8,maxRotation:0},grid:{display:false}},
              y:{beginAtZero:true,ticks:{color},title:{display:true,text:unit,color}}}}});
      } catch (error) {
        if (!controller.signal.aborted && dialog.open) status.textContent = error.message || 'Could not load this window.';
      }
    }
    for (const button of scaleButtons) button.addEventListener('click', () => { seconds = Number(button.dataset.seconds); draw(); });
    find('energyTimePrevious').addEventListener('click', () => { anchor = start - 1; draw(); });
    find('energyTimeNext').addEventListener('click', () => { anchor = end; draw(); });
    jump.addEventListener('change', () => {
      if (!jump.value || !jump.reportValidity()) return;
      anchor = Date.parse(jump.value + '+08:00');
      draw();
    });
    dialog.addEventListener('close', () => { pending?.abort(); chart?.destroy(); }, {once:true});
    draw();
  }
  return Object.freeze({previousQuery, compare, showChartSummary, openTimeChart});
});

