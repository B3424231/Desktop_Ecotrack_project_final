'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const firmware = path.join(__dirname, '..', 'firmware', 'heltec_dual_ir_charge');
const sketches = [1, 2].map(id => fs.readFileSync(path.join(firmware, 'device_' + id, 'device_' + id + '.ino'), 'utf8'));
const first = sketches[0];
const registeredProtocols = Object.keys(JSON.parse(fs.readFileSync(
  path.join(__dirname, '../config/ac-capabilities.json'), 'utf8')).protocols);

function runCapture(packet, rememberRaw = () => {}) {
  const section = first.match(/\nvoid captureCompletedIr\(\) \{\r?\n([\s\S]*?)\r?\n\}/);
  assert.ok(section, 'Capture uses a shared completed-frame handler');
  // Exercise the firmware's frame selection with a synthetic decoded packet.
  // The actual timings and checksums are handled by the Arduino decoder.
  const code = section[1]
    .replace(/\bdecode_results (packet|following)\{\};/g, 'const $1 = {};')
    .replace(/\b(?:constexpr|const) (?:uint16_t|bool) /g, 'const ')
    .replace(/\b(?:uint16_t|bool) /g, 'let ')
    .replace(/decode_type_t::/g, '')
    .replace(/nullptr/g, 'null')
    .replace(/&packet/g, 'packet');
  const queued = [];
  vm.runInNewContext('(function () {' + code + '})();', {
    kStartOffset: 1, IR_LEADING_PAIR_SKIP: 2, UNKNOWN: 'UNKNOWN',
    millis: () => 100, rememberRawDiagnosticCapture: rememberRaw,
    decodeIrCapture: output => {
      Object.assign(output, packet);
      return !packet.overflow && !packet.repeat && packet.rawlen > 1;
    },
    isLearnableIrFrame: (recognized, count) => recognized || count >= 24,
    queueIrFrame: (frame, offset, count) => queued.push([frame.decode_type, offset, count]),
  });
  return queued;
}

test('unknown captures remain unknown rather than being reassigned to a selected brand', () => {
  assert.deepEqual(runCapture({ decode_type: 'UNKNOWN', rawlen: 24 }), []);
  assert.deepEqual(runCapture({ decode_type: 'UNKNOWN', rawlen: 456 }), [['UNKNOWN', 1, 455]]);
});

test('incomplete and repeat-only captures are ignored for every registered protocol', () => {
  for (const protocol of registeredProtocols) {
    const packet = { decode_type: protocol, rawlen: 228 };
    assert.deepEqual(runCapture({ ...packet, overflow: true }), []);
    assert.deepEqual(runCapture({ ...packet, repeat: true }), []);
  }
});

test('every registered protocol uses the same queue path with its original decoded identity', () => {
  for (const protocol of [...registeredProtocols, 'NEC', 'SONY', 'RC5', 'RC6']) {
    assert.deepEqual(runCapture({ decode_type: protocol, rawlen: 228 }), [[protocol, 1, 227]]);
  }
});

test('combined raw captures remain complete for learning and are not split by brand', () => {
  for (const protocol of [...registeredProtocols, 'UNKNOWN']) {
    const rawbuf = Array.from({ length: 456 }, (_, index) => index + 100);
    const packet = { decode_type: protocol, rawlen: rawbuf.length, rawbuf };
    const remembered = [];
    const queued = runCapture(packet,
      (frame, time) => remembered.push({ raw: [...frame.rawbuf], time }));
    assert.deepEqual(remembered, [{ raw: rawbuf, time: 100 }]);
    assert.deepEqual(queued, [[protocol, 1, 455]]);
  }
});

function runDecoder(firstFrame, retryFrame) {
  const section = first.match(/\nbool decodeIrCapture\(decode_results &packet\) \{\r?\n([\s\S]*?)\r?\n\}/);
  assert.ok(section, 'A completed capture can be retried across all library decoders');
  const code = section[1]
    .replace(/static uint16_t originalTimings\[IR_CAPTURE_BUFFER\];/, 'const originalTimings = new Uint16Array(IR_CAPTURE_BUFFER);')
    .replace(/decode_results retry\{\};/, 'const retry = {};')
    .replace(/\bconst (?:uint16_t|uint8_t|bool) /g, 'const ')
    .replace(/\b(?:uint16_t|uint8_t|bool) /g, 'let ')
    .replace(/decode_type_t::/g, '')
    .replace(/nullptr/g, 'null')
    .replace(/&packet/g, 'packet')
    .replace(/&retry/g, 'retry')
    .replace(/packet = retry;/, 'Object.assign(packet, retry);');
  const packet = {};
  const calls = [];
  let reads = 0, tolerance = 25, resumes = 0;
  const raw = [...(firstFrame?.rawbuf || [900, 1500, 800, 250, 500, 250])];
  const context = {
    packet, IR_CAPTURE_BUFFER: 2048, IR_LEADING_PAIR_SKIP: 2, IR_RECOVERY_PAIR_SKIP: 8,
    IR_RECOVERY_TOLERANCE: 30, IR_RECOVERY_NOISE_US: 50, IR_LEARN_UNKNOWN_MIN_TIMINGS: 24,
    kStartOffset: 1, UNKNOWN: 'UNKNOWN', Uint16Array, max: Math.max, Serial: { println() {} },
    receiver: {
      getTolerance: () => tolerance,
      setTolerance: value => { tolerance = value; },
      resume: () => { resumes++; raw.fill(0); },
      decode: (output, save, skip, floor = 0) => {
        calls.push({ skip, floor, tolerance });
        const frame = reads++ === 0 ? firstFrame : retryFrame;
        if (!frame) {
          // The installed library rearms automatically when no decoder/hash matches.
          if (reads > 1) { resumes++; raw.fill(0); }
          return false;
        }
        Object.assign(output, { rawlen: raw.length, ...frame, rawbuf: raw });
        if (reads > 1) raw.fill(111); // The recovery noise filter mutates its input.
        return true;
      },
    },
  };
  const success = vm.runInNewContext('(function () {' + code + '})()', context);
  return { packet, success, calls, tolerance, resumes };
}

test('all protocols get an additional recovery pass while the original waveform stays available', () => {
  const rawbuf = Array.from({ length: 228 }, (_, index) => index + 200);
  for (const protocol of [...registeredProtocols, 'NEC', 'SONY']) {
    const result = runDecoder({ decode_type: 'UNKNOWN', rawbuf }, { decode_type: protocol, bits: 112 });
    assert.equal(result.success, true);
    assert.equal(result.packet.decode_type, protocol);
    assert.deepEqual(Array.from(result.packet.rawbuf).slice(0, rawbuf.length), rawbuf);
    assert.deepEqual(result.calls, [{ skip: 2, floor: 0, tolerance: 25 }, { skip: 8, floor: 50, tolerance: 30 }]);
    assert.equal(result.tolerance, 25, 'Restore standard tolerance for the next capture');
    assert.equal(result.resumes, 1, 'Resume capture once after both attempts');
  }
});

test('normal decoded messages use a single pass and retain their exact protocol', () => {
  const result = runDecoder({ decode_type: 'GREE' });
  assert.equal(result.packet.decode_type, 'GREE');
  assert.equal(result.calls.length, 1);
  assert.equal(result.resumes, 1);
});

test('a failed recovery keeps an unknown frame and its unfiltered timings', () => {
  const rawbuf = Array.from({ length: 228 }, (_, index) => index + 200);
  for (const fallback of [null, { decode_type: 'UNKNOWN', bits: 114 }]) {
    const result = runDecoder({ decode_type: 'UNKNOWN', rawbuf, bits: 114 }, fallback);
    assert.equal(result.packet.decode_type, 'UNKNOWN');
    assert.equal(result.packet.bits, 114);
    assert.deepEqual(Array.from(result.packet.rawbuf).slice(0, rawbuf.length), rawbuf);
    assert.equal(result.resumes, 1);
  }
});

test('overflowed and repeat-only captures are rearmed without a recovery attempt', () => {
  for (const flag of ['overflow', 'repeat']) {
    const result = runDecoder({ decode_type: 'UNKNOWN', [flag]: true });
    assert.equal(result.success, false);
    assert.equal(result.calls.length, 1);
    assert.equal(result.resumes, 1);
  }
  const noCapture = runDecoder(null);
  assert.equal(noCapture.success, false);
  assert.equal(noCapture.resumes, 0);
});

for (const [index, sketch] of sketches.entries()) {
  test('Device ' + (index + 1) + ' processes completed RX before preparing and sending TX', () => {
    const send = sketch.match(/void transmitAcIntent\([^)]*\) \{[\s\S]*?(?=\nvoid publishCaptureMetadata)/)?.[0];
    assert.ok(send);
    const order = ['xSemaphoreTake(', 'captureCompletedIr();', 'receiver.pause();', 'takeQueuedIrFrames();',
      'processQueuedIrFrames();', 'prepareAcState(', 'transmitter.sendAc(', 'receiver.resume();', 'xSemaphoreGive('];
    let previous = -1;
    for (const marker of order) {
      const next = send.indexOf(marker, previous + 1);
      assert.ok(next > previous, 'Expected ' + marker + ' after the preceding step');
      previous = next;
    }
    assert.match(send, /lastAcState\.model == desired\.model/);
    assert.equal((send.match(/transmitter\.sendAc\(/g) || []).length, 1, 'Leave repeats to the protocol encoder');
    assert.match(sketch, /deserializeJson\(capture, latestCapture\) \|\| capture\["state"\]\.isNull\(\)[\s\S]*?deserializeJson\(capture, latestDecodedCapture\)/);
  });
}
