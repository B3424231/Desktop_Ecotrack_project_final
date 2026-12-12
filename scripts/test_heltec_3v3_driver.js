'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const sketches = [1, 2].map(id => fs.readFileSync(path.join(__dirname,
  `../firmware/heltec_dual_ir_charge/device_${id}/device_${id}.ino`), 'utf8'));

function powerBoard(source) {
  const code = source.slice(source.indexOf('void setIrPinsInactive()'), source.indexOf('WiFiClientSecure cloudTls;'))
    .replace(/\b(?:void|bool) (\w+)\(/g, 'function $1(')
    .replace('bool awake', 'awake').replace(/\(gpio_num_t\)/g, '');
  const writes = [], modes = new Map(), levels = new Map(), receiverCalls = [];
  const write = (pin, level) => { writes.push([pin, level]); levels.set(pin, level); };
  const env = vm.createContext({
    IR_RX_PIN: 4, IR_TX_PIN: 5, VEXT_CONTROL_PIN: 36, IR_TX_INVERTED: false,
    IR_TX_ENABLED: true, PERIPHERAL_SETTLE_MS: 100, peripheralsAwake: false,
    LOW: 0, HIGH: 1, INPUT: 0, OUTPUT: 1, pdTRUE: 1, lastReportMs: 0,
    irCaptureMutex: {}, irCaptureTaskHandle: {}, millis: () => 10, delay() {},
    pdMS_TO_TICKS: n => n, xSemaphoreTake: () => 1, xSemaphoreGive() {},
    vTaskResume() {}, vTaskSuspend() {}, digitalWrite: write, gpio_set_level: write,
    pinMode: (pin, mode) => modes.set(pin, mode), gpio_hold_dis() {},
    gpio_deep_sleep_hold_dis() {}, gpio_pullup_dis() {}, gpio_pulldown_dis() {},
    beginBatteryStatus() {}, suspendBatteryStatus() {}, updateBatteryStatus() {}, updateBatteryLeds() {},
    receiver: { enableIRIn: () => receiverCalls.push('on'), disableIRIn: () => receiverCalls.push('off') },
  });
  vm.runInContext(code, env);
  return { env, writes, modes, levels, receiverCalls };
}

for (const [index, source] of sketches.entries()) {
  test(`Device ${index + 1}: boot, awake, sleep and wake keep fixed-3V3 IR TX inactive until sending`, () => {
    const board = powerBoard(source);
    board.env.beginPeripheralPowerOff();
    for (const awake of [true, false, true, false]) {
      assert.equal(board.env.setPeripheralsAwake(awake), true);
      assert.equal(board.levels.get(5), 0, 'The base driver must be LOW, never floating');
      assert.equal(board.modes.get(5), 1);
      assert.equal(board.modes.get(4), 0);
      assert.equal(board.levels.get(36), 1, 'Unused Ve stays off');
    }
    assert.ok(board.writes.every(([pin, level]) => pin !== 36 || level === 1));
    assert.deepEqual(board.receiverCalls, ['on', 'off', 'on', 'off']);
  });
}

function diagnostics(source = sketches[0]) {
  let now = 100;
  const calls = [];
  const body = source.split('// BEGIN LOCAL IR DIAGNOSTICS')[1].split('void serviceIrDiagnostics()')[0];
  const ledFunctions = ['updateBatteryLeds', 'finishIrTransmission'].map(name => {
    const match = source.match(new RegExp('void ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\r?\\n\\}'));
    assert.ok(match, name + ' exists');
    return match[0];
  }).join('\n');
  const code = (ledFunctions + '\n' + body)
    .replace(/IRsend diagnosticTransmitter\([^;]+;/, 'const diagnosticTransmitter = sender;')
    .replace('uint16_t rawReplayTicks[IR_CAPTURE_BUFFER] = {};', 'const rawReplayTicks = new Uint16Array(IR_CAPTURE_BUFFER);')
    .replace(/\b(?:constexpr|const) (?:uint32_t|uint16_t|bool) /g, 'const ')
    .replace(/\b(?:void|bool) (\w+)\(/g, 'function $1(')
    .replace(/const decode_results &packet/g, 'packet')
    .replace(/const char \*command/g, 'command')
    .replace(/uint32_t capturedMs/g, 'capturedMs')
    .replace(/uint16_t carrierKhz/g, 'carrierKhz')
    .replace(/bool transmitted/g, 'transmitted')
    .replace(/\b(?:uint32_t|uint16_t|uint8_t|bool) /g, 'let ')
    .replace(/\b(\d+)UL\b/g, '$1')
    .replace(/\.c_str\(\)/g, '');
  const env = vm.createContext({
    peripheralsAwake: true, IR_TX_ENABLED: true, IR_TX_PIN: 5, IR_TX_INVERTED: false,
    reportedBatteryPercent: 50, BATTERY_LOW_LED_PERCENT: 20,
    BATTERY_RED_LED_PIN: 7, POWER_BLUE_LED_PIN: 6,
    HIGH: 1, LOW: 0, pdTRUE: 1, IR_TX_ECHO_GUARD_MS: 100, irCaptureMutex: {},
    millis: () => now, int32_t: n => n | 0, uint32_t: n => n >>> 0, uint16_t: n => n & 65535, Uint8Array, Uint16Array,
    IR_CAPTURE_BUFFER: 2048, IR_LEARN_UNKNOWN_MIN_TIMINGS: 24, kStartOffset: 1, kRawTick: 2,
    typeToString: value => value, strlen: value => value.length,
    strncmp: (a, b, n) => a.slice(0, n) === b.slice(0, n) ? 0 : 1,
    strcmp: (a, b) => a === b ? 0 : 1, memcpy: (dest, src, n) => dest.set(src.slice(0, n)),
    Serial: { print() {}, printf() {}, println() {} },
    pdMS_TO_TICKS: n => n, xSemaphoreTake: () => 1,
    xSemaphoreGive: () => calls.push('unlock'),
    captureCompletedIr: () => calls.push('capture'), takeQueuedIrFrames: () => calls.push('take'),
    processQueuedIrFrames: () => calls.push('process'),
    receiver: { pause: () => calls.push('pause'), resume: () => calls.push('resume') },
    digitalWrite: (pin, value) => calls.push(['gpio', pin, value]), delay: ms => calls.push(['delay', ms]),
    sender: {
      begin: () => calls.push('begin'),
      enableIROut: (frequency, duty) => calls.push(['carrier', frequency, duty]),
      mark: us => calls.push(['mark', us]), space: us => calls.push(['space', us]),
    },
  });
  vm.runInContext(code, env);
  return { env, calls, advance(ms) { now += ms; }, get now() { return now; } };
}

test('carrier test is bounded and restores TX LOW and reception', () => {
  const board = diagnostics();
  assert.equal(board.calls.length, 0, 'No automatic carrier test');
  board.env.handleIrDiagnosticCommand('ir-test');
  assert.ok(board.calls.some(call => JSON.stringify(call) === JSON.stringify(['carrier', 38, 50])));
  assert.deepEqual(board.calls.filter(call => call[0] === 'mark'), Array(5).fill(['mark', 10000]));
  assert.deepEqual(board.calls.filter(call => call[0] === 'space'), Array(5).fill(['space', 40000]));
  assert.deepEqual(board.calls.slice(-6), [['gpio', 7, 1], ['delay', 100], ['gpio', 6, 1], ['gpio', 7, 0], 'resume', 'unlock']);
});

test('both controller sketches implement the same circuit and diagnostics', () => {
  const normalize = text => text.replace(/Device [12]/g, 'Device N').replace(/\r\n/g, '\n');
  assert.equal(normalize(sketches[0]), normalize(sketches[1]));
});

// These are isolated timing fixtures, not tested AC commands or emitted signals.
function rawFrame(protocol = 'SAMSUNG_AC', extra = {}) {
  const rawbuf = [50000, ...Array.from({ length: 25 }, (_, i) => i % 2 ? 850 : 280)];
  return { decode_type: protocol, rawbuf, rawlen: rawbuf.length, overflow: false, repeat: false, ...extra };
}

test('brand-independent replay preserves captured timings once without re-encoding', () => {
  for (const source of sketches) {
    for (const protocol of ['SAMSUNG_AC', 'DAIKIN', 'GREE', 'MIDEA', 'MITSUBISHI_AC', 'PANASONIC_AC', 'TCL112AC', 'UNKNOWN']) {
      const board = diagnostics(source), packet = rawFrame(protocol);
      const expected = packet.rawbuf.slice(1).map((ticks, index) => [index % 2 ? 'space' : 'mark', ticks * 2]);
      board.env.handleIrDiagnosticCommand('ir-learn 38');
      board.env.rememberRawDiagnosticCapture(packet, board.now);
      packet.rawbuf.fill(0); // Reusing the capture buffer cannot alter the saved signal.
      board.calls.length = 0;
      board.env.handleIrDiagnosticCommand('ir-replay');
      assert.deepEqual(board.calls.filter(call => ['mark', 'space'].includes(call[0])), expected);
      assert.ok(board.calls.some(call => JSON.stringify(call) === '["carrier",38,50]'));
      assert.deepEqual(board.calls.slice(-6), [['gpio', 7, 1], ['delay', 100], ['gpio', 6, 1], ['gpio', 7, 0], 'resume', 'unlock']);
      board.calls.length = 0;
      board.env.handleIrDiagnosticCommand('ir-replay');
      assert.equal(board.calls.filter(call => call[0] === 'mark').length, 0);
    }
  }
});

test('raw learning requires a fresh armed capture and rejects invalid timing envelopes', () => {
  const badZero = rawFrame(); badZero.rawbuf[3] = 0;
  const longMark = rawFrame(); longMark.rawbuf[1] = 40000;
  const tooLong = rawFrame('UNKNOWN', { rawbuf: [50000, ...Array(100).fill(20000)], rawlen: 101 });
  const packets = [badZero, longMark, tooLong,
    rawFrame('UNKNOWN', { rawlen: 10 }), rawFrame('UNKNOWN', { rawlen: 2049 }),
    rawFrame('UNKNOWN', { overflow: true }), rawFrame('UNKNOWN', { repeat: true }),
    rawFrame('UNKNOWN', { rawbuf: null })];
  for (const packet of packets) {
    const board = diagnostics();
    board.env.armRawDiagnostic(38);
    board.env.rememberRawDiagnosticCapture(packet, board.now);
    board.env.replayRawDiagnostic();
    assert.equal(board.calls.filter(call => call[0] === 'mark').length, 0);
  }
  for (const scenario of ['unarmed', 'before-arming', 'expired-window']) {
    const board = diagnostics();
    if (scenario !== 'unarmed') board.env.armRawDiagnostic(38);
    const capturedAt = scenario === 'before-arming' ? board.now - 1 : board.now;
    if (scenario === 'expired-window') board.advance(15000);
    board.env.rememberRawDiagnosticCapture(rawFrame(), capturedAt);
    board.env.replayRawDiagnostic();
    assert.equal(board.calls.filter(call => call[0] === 'mark').length, 0);
    assert.equal(board.calls.filter(call => call[0] === 'gpio' && call[1] === 7 && call[2] === 1).length, 0,
      'Refused or expired replays must not show a send blink');
  }
});

for (const [index, source] of sketches.entries()) {
  test(`Device ${index + 1}: send blink restores normal, low and unknown battery indications`, () => {
    for (const percent of [50, 20, 0, -1]) {
      const board = diagnostics(source);
      board.env.reportedBatteryPercent = percent;
      const low = percent >= 0 && percent <= 20;
      board.env.finishIrTransmission(true);
      assert.deepEqual(board.calls, [
        ['gpio', 5, 0], ['gpio', 7, low ? 0 : 1], ['delay', 100],
        ['gpio', 6, low ? 0 : 1], ['gpio', 7, low ? 1 : 0],
      ]);
      board.calls.length = 0;
      board.env.finishIrTransmission(false);
      assert.deepEqual(board.calls, [
        ['gpio', 5, 0], ['delay', 100], ['gpio', 6, low ? 0 : 1], ['gpio', 7, low ? 1 : 0],
      ], 'An unsuccessful send only restores the battery indicator');
    }
  });

  test(`Device ${index + 1}: sleep suppresses activity indication and learning does not blink`, () => {
    const board = diagnostics(source);
    board.env.armRawDiagnostic(38);
    assert.equal(board.calls.some(call => call[0] === 'gpio' && call[1] === 7 && call[2] === 1), false);
    board.calls.length = 0;
    board.env.peripheralsAwake = false;
    board.env.finishIrTransmission(true);
    assert.deepEqual(board.calls, [['gpio', 5, 0], ['delay', 100], ['gpio', 6, 0], ['gpio', 7, 0]]);
  });

  test(`Device ${index + 1}: normal AC commands blink only after a successful sender return`, () => {
    const send = source.match(/  const bool prepared = prepareAcState[\s\S]*?(?=  receiver.resume\(\);)/)?.[0];
    assert.ok(send);
    const code = send.replace(/const bool /g, 'const ').replace(/bool sent/g, 'let sent')
      .replace(/const stdAc::state_t \*previous/g, 'const previous').replace(/nullptr/g, 'null')
      .replace(/&lastAcState/g, 'lastAcState');
    for (const [prepared, sent] of [[true, true], [true, false], [false, false]]) {
      const board = diagnostics(source);
      Object.assign(board.env, {
        payload: {}, desired: {}, error: '', haveLastAcState: false,
        prepareAcState: () => prepared,
        transmitter: { sendAc: () => { board.calls.push('send'); return sent; } },
      });
      vm.runInContext(code, board.env);
      const blink = board.calls.findIndex(call => call[0] === 'gpio' && call[1] === 7 && call[2] === 1);
      if (sent) assert.ok(blink > board.calls.indexOf('send'), 'Blink follows actual sender completion');
      else assert.equal(blink, -1);
      if (!prepared) assert.deepEqual(board.calls, []);
    }
  });
}

test('raw replay retains long spaces and the explicitly selected carrier', () => {
  const board = diagnostics(), packet = rawFrame();
  packet.rawbuf[2] = 40000; // 80 ms gap, larger than uint16 microseconds.
  board.env.handleIrDiagnosticCommand('ir-learn 40');
  board.env.rememberRawDiagnosticCapture(packet, board.now);
  board.env.replayRawDiagnostic();
  assert.ok(board.calls.some(call => JSON.stringify(call) === '["carrier",40,50]'));
  assert.ok(board.calls.some(call => JSON.stringify(call) === '["space",80000]'));
});

test('raw diagnostics reject missing or malformed carrier choices', () => {
  for (const command of ['ir-learn', 'ir-learn 29', 'ir-learn 61', 'ir-learn 38x', 'ir-learn -1', 'ir-learn 3x', 'ir-learn380']) {
    const board = diagnostics();
    board.env.handleIrDiagnosticCommand(command);
    board.env.rememberRawDiagnosticCapture(rawFrame(), board.now);
    board.env.replayRawDiagnostic();
    assert.equal(board.calls.filter(call => call[0] === 'mark').length, 0);
  }
});

test('raw diagnostics refuse expired, asleep, disabled and busy transmissions', () => {
  for (const scenario of ['expired', 'asleep', 'disabled', 'busy']) {
    const board = diagnostics();
    board.env.armRawDiagnostic(38);
    board.env.rememberRawDiagnosticCapture(rawFrame(), board.now);
    if (scenario === 'expired') board.advance(120000);
    if (scenario === 'asleep') board.env.peripheralsAwake = false;
    if (scenario === 'disabled') board.env.IR_TX_ENABLED = false;
    if (scenario === 'busy') board.env.xSemaphoreTake = () => 0;
    board.env.replayRawDiagnostic();
    assert.equal(board.calls.filter(call => call[0] === 'mark').length, 0);
    assert.equal(board.calls.some(call => call[0] === 'gpio' && call[1] === 7 && call[2] === 1), false,
      'Refused replay must not indicate a transmission');
  }
});
