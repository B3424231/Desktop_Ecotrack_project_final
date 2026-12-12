'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require(process.env.ECOTRACK_PLAYWRIGHT || 'playwright');

test('recorded alert history plots all matching pages and handles undated and empty results', async () => {
  const browser = await chromium.launch({ executablePath: process.env.ECOTRACK_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
  try {
    const page = await browser.newPage({ timezoneId: 'Asia/Singapore' });
    const root = path.resolve(__dirname, '../public');
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const origin = 'http://127.0.0.1:18593';
    const records = Array.from({ length: 22 }, (_, i) => ({
      id: 'test-' + i, rule_id: 'fixture-rule', node_id: i === 0 ? 'node_101' : i === 21 ? 'node_retired' : 'node_202',
      room_id:i===0?'west-lab':i%2?'east-lab':'east-studio',
      content: (i===1?'Test East (recorded)|||':'')+'Temperature was ' + (i === 0 ? '31' : '28') + '°C',
      created: i === 21 ? undefined : i === 0 ? '2026-11-23T16:10:00Z' : '2026-11-25T17:00:00Z'
    }));
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/js/supabase-client.js') return route.fulfill({ contentType: 'text/javascript', body: 'window.supabaseClient = null;' });
      const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
      if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
      return route.fulfill({ status: 404, body: '' });
    });
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.exposeBinding('fixtureRead', async (_, channel) => {
      await pending;
      return { success: true, rules: [], ruleNodes: [], nodes: [{id:'node_101', name:'Test West'}, {id:'node_202',name:'Test East'}],
        buildings:[{id:'west',name:'West'},{id:'east',name:'East'}],
        floors:[{id:'west-1',name:'Floor 1',building_id:'west'},{id:'east-1',name:'Floor 1',building_id:'east'}],
        rooms:[{id:'west-lab',name:'Lab',floor_id:'west-1'},{id:'east-lab',name:'Lab',floor_id:'east-1'},{id:'east-studio',name:'Studio',floor_id:'east-1'},{id:'empty',name:'Office',floor_id:'east-1'}],
        data: channel === 'notifications-fetch-all' ? records : [] };
    });
    await page.addInitScript(() => {
      window.electron = { env: {}, on() {}, invoke: channel => window.fixtureRead(channel) };
    });
    await page.goto(origin + '/rules.html', { waitUntil: 'domcontentloaded' });
    await page.locator('#rulesLoadingState .eco-skeleton').waitFor();
    assert(await page.locator('#violationHistoryTableBody .eco-skeleton').first().isVisible());
    assert(await page.locator('#violationHistorySearch').isVisible());
    release();
    await page.locator('#historyTrendCanvas').waitFor();
    const values = () => page.evaluate(() => {
      const {datasets,labels}=Chart.getChart('historyTrendCanvas').data;
      return labels.map((_,i)=>datasets.reduce((sum,series)=>sum+series.data[i],0));
    });
    assert.deepEqual(await values(), [1, 0, 20]);
    assert.match(await page.locator('#historyTrendSummary').innerText(), /1 without a recorded date/);
    assert.equal(await page.locator('#violationHistoryTableBody tr').count(), 20);
    assert.equal(await page.getByRole('cell',{name:'Test East (recorded)',exact:true}).count(),1);
    const menu = name => page.getByRole('combobox',{name,exact:true});
    async function choose(name, option) {
      await menu(name).click();
      await page.getByRole('option',{name:option,exact:true}).click();
    }
    await choose('Room','East / Floor 1 / Office');
    assert.match(await page.locator('#historyTrendSummary').innerText(), /No recorded alerts/);
    await choose('Room','All rooms');
    await choose('Floor','West / Floor 1');
    assert.deepEqual(await values(),[1]);
    await choose('Floor','All floors');
    const legendPoint = await page.evaluate(() => {
      const box = Chart.getChart('historyTrendCanvas').legend.legendHitBoxes[0];
      return {x:box.left+box.width/2,y:box.top+box.height/2};
    });
    await page.locator('#historyTrendCanvas').click({position:legendPoint});
    await page.waitForFunction(()=>document.getElementById('alertBuilding').value==='east');
    assert.equal(await menu('Building').innerText(),'East');
    await menu('Floor').focus();
    await menu('Floor').press('ArrowDown'); await menu('Floor').press('Enter');
    assert.deepEqual(await page.locator('#alertRoom option').allTextContents(),['All rooms','Lab','Office','Studio']);
    await choose('Room','Lab');
    assert.deepEqual(await values(),[10]);
    assert.equal(await page.getByRole('cell',{name:'Controller name unavailable',exact:true}).count(),1);
    assert(!((await page.locator('#violationHistoryTableBody').innerText()).includes('node_')));
    await choose('Building','West');
    assert.equal(await page.locator('#alertFloor').inputValue(),'');
    assert.equal(await menu('Room').isEnabled(),true);
    assert.equal(await menu('Room').innerText(),'All rooms');
    assert.equal(await page.getByRole('cell',{name:'Test West',exact:true}).count(),1);
    await page.locator('.view-violation-detail-btn').first().click();
    assert.equal(await page.locator('#modalControlName').textContent(),'Test West');
    await page.locator('#closeViolationDetailModal').click();
    await choose('Building','All buildings');
    await page.locator('#violationNextPageBtn').click();
    assert.equal(await page.locator('#violationHistoryTableBody tr').count(), 2);
    assert.deepEqual(await values(), [1, 0, 20]);
    await page.locator('#violationHistorySeverityFilter').selectOption('critical');
    assert.deepEqual(await values(), [1]);
    await page.locator('#violationHistorySearch').fill('Test East');
    assert(await page.locator('#historyTrendPlot').isHidden());
    assert.match(await page.locator('#historyTrendSummary').innerText(), /No recorded alerts/);
    await page.locator('#violationHistorySeverityFilter').selectOption('all');
    assert.deepEqual(await values(), [20]);
    await page.getByRole('button', { name: 'Manage rules' }).click();
    assert(await page.locator('#activeRulesModal').isVisible());
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
