'use strict';
// The production HTML, scripts and export libraries run with fully intercepted fixture data.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require(process.env.ECOTRACK_PLAYWRIGHT || 'playwright');

(async () => {
  const browser = await chromium.launch({headless: true,
    executablePath: process.env.ECOTRACK_QA_BROWSER || 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
  try {
    const page = await browser.newPage({viewport: {width: 1000, height: 850}});
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      document.addEventListener('DOMContentLoaded', () => document.documentElement.classList.add('dark'));
      window.electron = {invoke: async channel => channel === 'scheduler-fetch-data' ? {success: true,
        nodes: [{id: 'controller-only', name: 'Fixture Controller', room_id: 'room'}],
        rooms: [{id: 'room', name: 'Fixture Room', floor_id: 'floor'}],
        floors: [{id: 'floor', name: 'Fixture Floor', building_id: 'building'}],
        buildings: [{id: 'building', name: 'Fixture Building'}]
      } : {success: true, data: {changed: 0}}};
    });
    const origin = 'http://localhost:5000', publicDir = path.resolve(__dirname, '../public');
    const assets = new Set(['sensor-logs.html', 'styles.css', 'css/sensor-forecast.css', 'css/sensor-workspace.css',
      'js/aircon-state.js', 'js/sensor-workspace.js', 'js/energy-comparison.js', 'js/forecast-navigation.js', 'vendor/tailwindcss.js',
      'vendor/jspdf.umd.min.js', 'vendor/jspdf.plugin.autotable.min.js', 'vendor/exceljs.min.js']);
    const tx = {id: 'fixture-tx', node_id: 'controller-only', cloud_node_id: 'controller-only', device_id: 'esp32s3-001122334455',
      observed_at: '2026-10-19T16:00:03Z', rssi_dbm:-65,connection_status:'online',connection_observed_at:'2026-10-19T16:00:03Z', ac_on: null, sensor_name: 'Fixture Controller', room_id: 'room',
      control_snapshot: {configured_state: {power: false, mode: 'cool', temp: 26, fan: 'low'}}};
    const rx = {...tx, id: 'fixture-rx', observed_at: '2026-10-19T16:00:05Z',rssi_dbm:null,connection_status:null,connection_observed_at:null,
      control_snapshot: {configured_state: {mode: 'auto', temp: 24, fan: 'high'}}};
    let events = Array.from({length: 51}, (_, i) => ({...tx, id: 'fixture-tx-' + i}));
    let lastFilter;
    await page.route('**/*', route => {
      const url = new URL(route.request().url()), asset = url.pathname.slice(1);
      if (url.origin !== origin) return route.abort();
      if (assets.has(asset)) return route.fulfill({path: path.join(publicDir, asset)});
      const endpoint = url.pathname.split('/').at(-1);
      if (endpoint === 'device-events') {
        lastFilter = url.searchParams;
        const matches = lastFilter.get('start_time') === '02:00' ? [] : events;
        const offset = (Number(lastFilter.get('page')) - 1) * Number(lastFilter.get('per_page'));
        return route.fulfill({json: {items: matches.slice(offset, offset + Number(lastFilter.get('per_page'))),
          total: matches.length, snapshot: '1'}});
      }
      if (endpoint === 'devices' || endpoint === 'changes') return route.fulfill({json: {items: [], generation: 'fixture', version: 1}});
      if (endpoint === 'analytics') return route.fulfill({json: {sample_count: 0, points: []}});
      if (endpoint === 'energy') return route.fulfill({json: {available: false, points: [], devices: []}});
      if (endpoint === 'telemetry') return route.fulfill({json: {items: [], total: 0, snapshot: '0'}});
      return route.fulfill({status: 404});
    });
    await page.goto(origin + '/sensor-logs.html?date=2026-10-20');
    await page.locator('a[href="#sensorLogTitle"]').click();
    const table = page.locator('#sensorLogTable');
    await table.getByText('COOL', {exact:true}).first().waitFor();
    const headings = ['Timestamp (UTC+08:00)', 'AC Device Name', 'Building', 'Floor', 'Room', 'Attached Aircon Type',
      'AC State', 'Temperature Setpoint (°C)', 'Blower Fan Speed', 'RSSI (dBm)', 'Recorded Status'];
    assert.deepEqual(await table.locator('th').allTextContents(), headings);
    assert.equal(await page.locator('#sensorPageInfo').innerText(), '1–50 of 51');
    assert.equal(lastFilter.get('from'), '2026-10-19T16:00:00.000Z');
    assert.match(await table.innerText(), /Fixture Building.*Fixture Floor.*Fixture Room/s);
    assert.doesNotMatch(await table.innerText(), /Confirmed ON/);
    const firstRow = table.locator('tbody tr').first();
    assert.equal(await firstRow.locator('td').nth(9).innerText(),'-65');
    assert.equal(await firstRow.locator('td').nth(10).innerText(),'online');
    assert.match(await firstRow.locator('td').nth(9).getAttribute('title'),/Connection recorded/);
    await page.locator('#sensorNext').click();
    await page.waitForFunction(() => document.getElementById('sensorPageInfo').textContent === '51–51 of 51');
    await page.locator('#sensorPrevious').click();
    await page.waitForFunction(() => document.getElementById('sensorPageInfo').textContent === '1–50 of 51');
    events = [rx, ...events];
    await table.getByText('AUTO', {exact:true}).waitFor({timeout: 10000});
    assert.equal(await table.locator('tbody tr').first().locator('td').nth(9).innerText(),'—');
    assert.equal(await table.locator('tbody tr').first().locator('td').nth(10).innerText(),'—');
    await page.locator('#sensorSelect').selectOption('controller-only');
    await page.waitForFunction(() => !document.getElementById('sensorRefresh').disabled);
    assert.equal(lastFilter.get('node_id'), 'controller-only');
    await page.locator('#sensorTimeStart').fill('02:00');
    await page.locator('#sensorTimeStart').dispatchEvent('change');
    await table.getByText('No AC Device Readings for This Interval').waitFor();
    await page.locator('#sensorClearTime').click();
    await table.getByText('AUTO', {exact:true}).waitFor();
    for (const format of ['xlsx', 'pdf']) {
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator(`[data-export="${format}"]`).click()]);
      const bytes = [];
      for await (const chunk of await download.createReadStream()) bytes.push(chunk);
      const buffer = Buffer.concat(bytes);
      if (format === 'pdf') {
        assert.equal((buffer.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 1);
        assert.doesNotMatch(buffer.toString('latin1'), /\b(?:BT|Do)\b/);
      }
      else {
        const cells = await page.evaluate(async data => {
          const book = new ExcelJS.Workbook();
          await book.xlsx.load(new Uint8Array(data));
          return book.worksheets.map(sheet => sheet.actualRowCount);
        }, Array.from(buffer));
        assert.deepEqual(cells, [0]);
      }
    }
    assert.deepEqual(errors, []);
    console.log('PASS real Daily Logs UI, original headers, operating modes, pagination, UTC+08:00 and device filters, polling, recorded RSSI/status, unknown historical values, PDF and XLSX.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
