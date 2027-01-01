'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const loadshedSource = fs.readFileSync(path.join(root, 'src', 'loadshed.js'), 'utf8');
const saleSource = fs.readFileSync(path.join(root, 'sale', 'index.html'), 'utf8');

function sandbox() {
  const clock = { now: 1000 };
  const observers = [];
  const intervals = new Map();
  const timeouts = new Map();
  let timerId = 0;
  class FakePerformanceObserver {
    static supportedEntryTypes = ['longtask', 'event'];
    constructor(callback) { this.callback = callback; this.type = null; observers.push(this); }
    observe(options) { this.type = options.type; }
    disconnect() { this.disconnected = true; }
  }
  const window = {};
  window.window = window;
  window.parent = window;
  const context = {
    window,
    document: {},
    performance: { now: () => clock.now },
    PerformanceObserver: FakePerformanceObserver,
    AbortController,
    setInterval(callback, milliseconds) { const id = ++timerId; intervals.set(id, { callback, milliseconds }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, milliseconds) { const id = ++timerId; timeouts.set(id, { callback, milliseconds }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    Date, JSON, Math, Number, Object, Set, TypeError, Error, String, Array
  };
  vm.createContext(context);
  vm.runInContext(loadshedSource, context, { filename: 'src/loadshed.js' });
  return { clock, observers, intervals, timeouts, window };
}

function observer(env, type) {
  const item = env.observers.find((candidate) => candidate.type === type);
  assert.ok(item, `missing ${type} observer`);
  return item;
}

function runtimeIn(env, overrides = {}) {
  const { elements: customElements, ladder: customLadder, ...options } = overrides;
  const elements = customElements || [
    { id: 'always', label: 'Always protected', neverShed: true },
    { id: 'crowd', label: 'Crowd' }
  ];
  const ladder = customLadder || [
    { id: 'crowd', label: 'Crowd', order: 1, shed: () => {}, restore: () => {} }
  ];
  return env.window.Loadshed.create({
    elements,
    ladder,
    visiblePressureMs: 0,
    persistedPressureMs: 10000,
    ...options
  }).start();
}

function trustedClick(env, interactionId, duration, startTime) {
  env.clock.now = startTime;
  observer(env, 'event').callback({ getEntries: () => [
    { name: 'click', interactionId, duration, startTime }
  ] });
}

function twoHitches(env, startTime) {
  env.clock.now = startTime;
  observer(env, 'longtask').callback({ getEntries: () => [
    { duration: 55, startTime }, { duration: 55, startTime }
  ] });
}

function agentTool(runtime, name) {
  const tool = runtime.toolDefinitions().find((item) => item.name === name);
  assert.ok(tool, `missing tool ${name}`);
  return tool;
}

function cutCrowd(env, seam) {
  env.clock.now = 999;
  seam.setBusyworkLevel(100);
  observer(env, 'event').callback({ getEntries: () => [
    { name: 'click', interactionId: 1, duration: 120, startTime: 999 }
  ] });
  env.clock.now = 1000;
  observer(env, 'longtask').callback({ getEntries: () => [
    { duration: 55, startTime: 1000 }, { duration: 55, startTime: 1000 }
  ] });
  const receipt = seam.getSnapshot().receipts.find((item) => item.kind === 'shed' && item.shed.stepId === 'crowd');
  assert.ok(receipt, 'the crowd cut did not happen');
  return receipt;
}

test('a click after full restoration cannot rewrite the historical cut comparison', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const receipt = cutCrowd(env, seam);
  assert.equal(receipt.interaction.afterMs, null, 'no after-click exists yet');
  const off = seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: false });
  assert.equal(off.ok, true, 'turning the promise off restores the ladder');
  env.clock.now = 5000;
  observer(env, 'event').callback({ getEntries: () => [
    { name: 'click', interactionId: 2, duration: 8, startTime: 5000 }
  ] });
  const snapshot = seam.getSnapshot();
  const shedAfter = snapshot.receipts.find((item) => item.kind === 'shed' && item.shed.stepId === 'crowd');
  assert.equal(shedAfter.interaction.afterMs, null, 'the post-restoration click must not become after-cut evidence');
  const fabricated = snapshot.receipts.find((item) => item.kind === 'measurement' && item.shedReceiptId === shedAfter.id);
  assert.equal(fabricated, undefined, 'no measurement receipt may compare a click with a restored cut');
  runtime.stop();
});

test('an active promise can renegotiate its ceiling while its only relief step is cut', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  cutCrowd(env, seam);
  const renegotiated = seam.setSmoothnessContract({ maxInteractionLatencyMs: 150, protectedElement: 'always', active: true });
  assert.equal(renegotiated.ok, true, 'renegotiation must not be refused while the relief step is temporarily cut');
  assert.equal(renegotiated.promise.maxInteractionLatencyMs, 150);
  runtime.stop();
});

test('the sale click readout uses nullish coalescing so a 0 ms after-click is not replaced', () => {
  assert.match(saleSource, /latest\.afterMs \?\? latest\.beforeMs/, 'sale readout must use ?? for the after-click value');
});

test('a trusted click while the cut is still open completes the before/after comparison', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const receipt = cutCrowd(env, seam);
  assert.ok(receipt.evidenceGaps.includes('Ask for one trusted click after the last cut to complete the comparison.'));
  trustedClick(env, 2, 8, 2000);
  const snapshot = seam.getSnapshot();
  const shed = snapshot.receipts.find((item) => item.id === receipt.id);
  assert.equal(shed.interaction.afterMs, 8);
  const measurements = snapshot.receipts.filter((item) => item.kind === 'measurement' && item.shedReceiptId === receipt.id);
  assert.equal(measurements.length, 1);
  assert.match(measurements[0].summary, /120 ms before, 8 ms after/);
  runtime.stop();
});

function readComparison(seam, shedId) {
  const { receipts } = seam.getSnapshot();
  const shed = receipts.find((item) => item.id === shedId);
  const measurements = receipts.filter((item) => item.kind === 'measurement' && item.shedReceiptId === shedId);
  assert.equal(measurements.length, 1);
  const [measurement] = measurements;
  for (const key of ['interactionId', 'afterMs', 'trust']) {
    assert.equal(measurement.interaction[key], shed.interaction[key], key);
  }
  return measurement;
}

test('the first after-cut interaction can grow but a different click cannot rewrite either receipt', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const cut = cutCrowd(env, seam);
  trustedClick(env, 2, 24, 2000);
  const first = readComparison(seam, cut.id);
  assert.equal(first.interaction.afterMs, 24);
  trustedClick(env, 2, 40, 2030);
  const grown = readComparison(seam, cut.id);
  assert.equal(grown.id, first.id);
  assert.equal(grown.interaction.interactionId, 2);
  assert.equal(grown.interaction.afterMs, 40);
  assert.match(grown.summary, /40 ms after/);
  trustedClick(env, 3, 160, 2500);
  assert.equal(seam.inspect().interaction.latestTrusted.interactionId, 3);
  assert.deepEqual(readComparison(seam, cut.id), grown);
  runtime.stop();
});

for (const gap of [50, 6]) {
  for (const keyFirst of [true, false]) {
    test(`a click beats a keydown ${gap} ms later reported ${keyFirst ? 'before' : 'after'} the fallback`, () => {
      const env = sandbox();
      const runtime = runtimeIn(env);
      const seam = runtime.testSeam();
      seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
      const cut = cutCrowd(env, seam);
      env.clock.now = 2005;
      seam.recordPageMeasuredClick({ isTrusted: true, timeStamp: 2000 });
      const fallback = [...env.timeouts.values()].find((timer) => timer.milliseconds === 80);
      const reportKey = () => observer(env, 'event').callback({ getEntries: () => [
        { name: 'keydown', interactionId: 3, duration: 24, startTime: 2000 + gap }
      ] });
      env.clock.now = 2080;
      if (keyFirst) reportKey();
      env.clock.now = 2085;
      fallback.callback();
      if (!keyFirst) reportKey();
      const result = readComparison(seam, cut.id);
      assert.equal(result.interaction.afterMs, 5);
      assert.equal(result.interaction.trust, 'page-measured');
      assert.match(result.summary, /5 ms after/);
      assert.equal(seam.inspect().interaction.trustedCount, 3);
      runtime.stop();
    });
  }
}

test('only matching browser timing can promote a page-measured after-cut click', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const cut = cutCrowd(env, seam);
  env.clock.now = 2010;
  seam.recordPageMeasuredClick({ isTrusted: true, timeStamp: 2000 });
  env.clock.now = 2090;
  [...env.timeouts.values()][0].callback();
  const estimate = readComparison(seam, cut.id);
  assert.equal(estimate.interaction.trust, 'page-measured');
  assert.equal(estimate.interaction.afterMs, 10);
  trustedClick(env, 3, 160, 2200);
  assert.deepEqual(readComparison(seam, cut.id), estimate);
  observer(env, 'event').callback({ getEntries: () => [
    { name: 'click', interactionId: 4, duration: 56, startTime: 2000 }
  ] });
  const promoted = readComparison(seam, cut.id);
  assert.equal(promoted.id, estimate.id);
  assert.equal(promoted.interaction.trust, 'trusted-user');
  assert.equal(promoted.interaction.interactionId, 4);
  assert.equal(promoted.interaction.afterMs, 56);
  runtime.stop();
});

test('a held click with earlier pointerdown still promotes its page-measured after-cut estimate', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const cut = cutCrowd(env, seam);
  env.clock.now = 2090;
  seam.recordPageMeasuredClick({ isTrusted: true, timeStamp: 2080 });
  env.clock.now = 2170;
  [...env.timeouts.values()][0].callback();
  const estimate = readComparison(seam, cut.id);
  assert.equal(estimate.interaction.trust, 'page-measured');
  assert.equal(estimate.interaction.afterMs, 10);
  observer(env, 'event').callback({ getEntries: () => [
    { name: 'pointerdown', interactionId: 4, duration: 24, startTime: 2000 },
    { name: 'click', interactionId: 4, duration: 152, startTime: 2080 }
  ] });
  const promoted = readComparison(seam, cut.id);
  assert.equal(promoted.id, estimate.id);
  assert.equal(promoted.interaction.trust, 'trusted-user');
  assert.equal(promoted.interaction.interactionId, 4);
  assert.equal(promoted.interaction.afterMs, 152);
  trustedClick(env, 5, 32, 2300);
  assert.deepEqual(readComparison(seam, cut.id), promoted);
  runtime.stop();
});

test('a late pointerdown moves a held click ahead of a keydown without duplicating the click', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const cut = cutCrowd(env, seam);
  env.clock.now = 2090;
  seam.recordPageMeasuredClick({ isTrusted: true, timeStamp: 2080 });
  env.clock.now = 2150;
  observer(env, 'event').callback({ getEntries: () => [
    { name: 'keydown', interactionId: 3, duration: 24, startTime: 2050 },
    { name: 'click', interactionId: 4, duration: 56, startTime: 2080 },
    { name: 'pointerdown', interactionId: 4, duration: 32, startTime: 2000 }
  ] });
  env.clock.now = 2170;
  [...env.timeouts.values()][0].callback();
  const result = readComparison(seam, cut.id);
  assert.equal(result.interaction.interactionId, 4);
  assert.equal(result.interaction.afterMs, 56);
  assert.equal(result.interaction.trust, 'trusted-user');
  assert.equal(seam.inspect().interaction.trustedCount, 3);
  runtime.stop();
});

test('a manual cut after restoration does not reopen the old automatic cut comparison', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const receipt = cutCrowd(env, seam);
  const off = seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: false });
  assert.equal(off.ok, true);
  assert.ok(seam.getSnapshot().evidenceGaps.includes('The last cut was restored before a trusted after-click was captured; that comparison stays incomplete.'));
  env.clock.now = 5000;
  const manual = seam.applyAdaptation({ stepId: 'crowd', action: 'shed' });
  assert.equal(manual.ok, true);
  trustedClick(env, 2, 8, 6000);
  const snapshot = seam.getSnapshot();
  const shed = snapshot.receipts.find((item) => item.id === receipt.id);
  assert.equal(shed.interaction.afterMs, null, 'the old automatic cut must not absorb a click taken during a later manual cut');
  assert.equal(snapshot.receipts.find((item) => item.kind === 'measurement' && item.shedReceiptId === receipt.id), undefined);
  runtime.stop();
});

test('a throwing page callback cannot turn a completed agent tool call into a failure', async () => {
  const env = sandbox();
  let receiptCalls = 0;
  const runtime = runtimeIn(env, {
    onReceipt: () => { receiptCalls += 1; if (receiptCalls === 1) throw new Error('page render bug'); },
    onState: () => { throw new Error('page state bug'); }
  });
  const result = await agentTool(runtime, 'set_smoothness_contract').execute({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  assert.equal(result.ok, true, result.summary);
  assert.equal(typeof result.receiptId, 'number');
  const snapshot = runtime.testSeam().getSnapshot();
  assert.equal(snapshot.promise.active, true);
  assert.equal(snapshot.receipts.filter((item) => item.kind === 'contract').length, 1);
  runtime.stop();
});

test('a shedable ladder step without both callbacks is rejected at construction', () => {
  const env = sandbox();
  const elements = [{ id: 'always', label: 'Always protected', neverShed: true }, { id: 'crowd', label: 'Crowd' }, { id: 'fixed', label: 'Fixed' }];
  assert.throws(
    () => env.window.Loadshed.create({ elements, ladder: [{ id: 'crowd', label: 'Crowd', order: 1, restore: () => {} }] }),
    { name: 'TypeError', message: /shed and restore functions: crowd/ }
  );
  assert.throws(
    () => env.window.Loadshed.create({ elements, ladder: [{ id: 'crowd', label: 'Crowd', order: 1, shed: () => {} }] }),
    { name: 'TypeError', message: /shed and restore functions: crowd/ }
  );
  const runtime = env.window.Loadshed.create({ elements, ladder: [
    { id: 'crowd', label: 'Crowd', order: 1, shed: () => {}, restore: () => {} },
    { id: 'fixed', label: 'Fixed', order: 2, shedable: false }
  ] });
  assert.equal(runtime.testSeam().adaptationOptions().ladder.length, 2);
});

test('a third automatic cut names the most recent previous cut, not the ladder-first one', () => {
  const env = sandbox();
  const runtime = runtimeIn(env, {
    elements: [{ id: 'always', label: 'Always protected', neverShed: true }, { id: 'crowd', label: 'Alpha' }, { id: 'beta', label: 'Beta' }, { id: 'gamma', label: 'Gamma' }],
    ladder: [
      { id: 'crowd', label: 'Alpha', order: 1, shed: () => {}, restore: () => {} },
      { id: 'beta', label: 'Beta', order: 2, shed: () => {}, restore: () => {} },
      { id: 'gamma', label: 'Gamma', order: 3, shed: () => {}, restore: () => {} }
    ]
  });
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  cutCrowd(env, seam);
  trustedClick(env, 2, 150, 2000);
  twoHitches(env, 2100);
  trustedClick(env, 3, 150, 3200);
  twoHitches(env, 3300);
  const summaries = seam.getSnapshot().receipts.filter((item) => item.kind === 'shed').map((item) => item.summary).reverse();
  assert.equal(summaries.length, 3);
  assert.match(summaries[1], /^Alpha cut did not clear the hitches; cutting Beta\./);
  assert.match(summaries[2], /^Beta cut did not clear the hitches; cutting Gamma\./);
  runtime.stop();
});

test('both demo toggles revert refused changes and Sale hides its inactive agent marker', () => {
  const indexSource = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  for (const [name, source] of [['index.html', indexSource], ['sale/index.html', saleSource]]) {
    assert.match(source, /ui\.promiseToggle\.checked = !active;/, `${name} must revert the toggle to the opposite of the refused request`);
    assert.doesNotMatch(source, /if \(!result\.ok\) \{\s*ui\.promiseToggle\.checked = false;/, `${name} must not force the toggle off after a refused off-switch`);
  }
  assert.match(
    saleSource,
    /\.agent-promise\[hidden\]\s*\{\s*display:\s*none;/,
    'Sale CSS must not override the marker hidden attribute when tools or the promise are inactive'
  );
});

test('restoreAll validates its caller like every other mutator', () => {
  assert.match(loadshedSource, /restoreAll\(caller = 'page-control'\) \{\s*ensureCaller\(caller\);/);
});

test('setBusyworkLevel rejects malformed levels instead of coercing them and clearing pressure', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  for (const [input, expected] of [['70', 70], ['12.5', 12.5], ['0', 0], ['100', 100], [70, 70], [0, 0]]) {
    assert.equal(runtime.setBusyworkLevel(input, 'page-control'), expected, `${JSON.stringify(input)} is a valid level`);
  }
  runtime.setBusyworkLevel('100', 'page-control');
  for (const input of ['', ' ', '\n', ' 70', '70 ', '0x10', '1e1', '-1', '101', 'Infinity', null, undefined, false, true, [], NaN, Infinity, -1, 101]) {
    assert.throws(
      () => runtime.setBusyworkLevel(input, 'page-control'),
      { name: 'TypeError', message: 'Busywork level must be between 0 and 100.' },
      `${String(input)} (${typeof input}) must be refused`
    );
    assert.equal(runtime.getSnapshot().pressure, 100, `${String(input)} (${typeof input}) must not change pressure`);
  }
  // Baseline kept from before the fix: a decimal string past double precision
  // rounds exactly as Number() does, so this one reads as 100 and is accepted.
  runtime.setBusyworkLevel('70', 'page-control');
  assert.equal(runtime.setBusyworkLevel('100.00000000000000001', 'page-control'), 100);
  runtime.stop();
});

test('sinceIso accepts only ISO 8601 instants and filters from the epoch correctly', () => {
  const env = sandbox();
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const all = seam.interventionReceipts({}).receipts.length;
  assert.ok(all >= 1);
  assert.equal(seam.interventionReceipts({ sinceIso: '1970-01-01T00:00:00.000Z' }).receipts.length, all);
  assert.equal(seam.interventionReceipts({ sinceIso: '2999-01-01T00:00:00.000Z' }).receipts.length, 0);
  assert.throws(() => seam.interventionReceipts({ sinceIso: 'March 5, 2026' }), { message: /ISO date string/ });
  assert.throws(() => seam.interventionReceipts({ sinceIso: '2026-13-45T99:99:99Z' }), { message: /ISO date string/ });
  runtime.stop();
});

// The same sandbox as sandbox(), except that its Date reads a fixed wall clock, so every receipt is stamped
// at fixedIso. The sinceIso grammar test and the sinceIso tool description test below use it; sandbox() keeps the real Date.
function sandboxAt(fixedIso) {
  const fixed = Date.parse(fixedIso);
  class FixedDate extends Date {
    constructor(...args) { if (args.length === 0) super(fixed); else super(...args); }
    static now() { return fixed; }
  }
  const clock = { now: 1000 };
  const observers = [];
  const intervals = new Map();
  const timeouts = new Map();
  let timerId = 0;
  class FakePerformanceObserver {
    static supportedEntryTypes = ['longtask', 'event'];
    constructor(callback) { this.callback = callback; this.type = null; observers.push(this); }
    observe(options) { this.type = options.type; }
    disconnect() { this.disconnected = true; }
  }
  const window = {};
  window.window = window;
  window.parent = window;
  const context = {
    window,
    document: {},
    performance: { now: () => clock.now },
    PerformanceObserver: FakePerformanceObserver,
    AbortController,
    setInterval(callback, milliseconds) { const id = ++timerId; intervals.set(id, { callback, milliseconds }); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback, milliseconds) { const id = ++timerId; timeouts.set(id, { callback, milliseconds }); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    Date: FixedDate, JSON, Math, Number, Object, Set, TypeError, Error, String, Array
  };
  vm.createContext(context);
  vm.runInContext(loadshedSource, context, { filename: 'src/loadshed.js' });
  return { clock, observers, intervals, timeouts, window };
}

// Fixed sandbox clocks: a day in the past, the last half second of a day, and a future new year.
const SINCE_ISO_CLOCKS = ['2020-12-15T12:00:00.000Z', '2026-12-15T23:59:59.500Z', '2030-01-01T00:00:00.000Z'];

test('sinceIso refuses impossible dates, T24:00 and a time without a zone, and reads valid forms as UTC', async (t) => {
  for (const fixedIso of SINCE_ISO_CLOCKS) await t.test(`sandbox clock ${fixedIso}`, () => checkSinceIsoGrammar(fixedIso));
});

function checkSinceIsoGrammar(fixedIso) {
  const env = sandboxAt(fixedIso);
  const runtime = runtimeIn(env);
  const seam = runtime.testSeam();
  seam.setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const newest = seam.interventionReceipts({}).receipts[0];
  assert.equal(newest.atIso, fixedIso);
  const at = Date.parse(newest.atIso);
  assert.ok(Number.isFinite(at));
  const count = (sinceIso) => seam.interventionReceipts({ sinceIso }).receipts.length;
  const refused = (sinceIso) => assert.throws(() => seam.interventionReceipts({ sinceIso }), { message: /ISO date string/ });

  // Impossible calendar days are refused, not rolled into the next month.
  for (const text of ['2026-02-30', '2026-02-31', '2026-04-31', '2027-02-29', '2026-02-29', '2026-06-31', '2026-00-10', '2026-01-00',
    '2026-02-30T00:00:00Z', '2027-02-29T12:00:00+00:00']) refused(text);
  // Leap days that exist are accepted, and read as UTC midnight.
  assert.equal(count('2028-02-29'), count('2028-02-29T00:00:00Z'));
  assert.equal(count('2028-02-29'), count('2028-02-29T00:00:00.000+00:00'));
  assert.equal(count('2000-02-29'), count('2000-02-29T00:00Z'));
  refused('1900-02-29');

  // A date-only value is UTC midnight: the receipt's own UTC day includes it, the next UTC day does not.
  const day = newest.atIso.slice(0, 10);
  assert.equal(count(day), seam.interventionReceipts({}).receipts.filter((r) => Date.parse(r.atIso) >= Date.parse(`${day}T00:00:00Z`)).length);
  const nextDay = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  assert.equal(count(nextDay), 0);

  // Hours 00-23 only; minutes, seconds and offset parts are range-checked too.
  for (const text of ['2026-12-15T24:00:00Z', '2026-12-15T24:00Z', '2026-12-15T24:00:00.000Z', '2026-12-15T25:00Z', '2026-12-15T12:60Z',
    '2026-12-15T12:00:60Z', '2026-12-15T12:00+24:00', '2026-12-15T12:00+05:60']) refused(text);
  // Both spellings of the last second of the UTC day before the receipt's day are accepted. Every receipt
  // carries the fixed clock, which is later than both, so both counts are all receipts.
  const dayBefore = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  assert.equal(count(`${dayBefore}T23:59:59Z`), count(`${dayBefore}T23:59:59.999+00:00`));
  assert.equal(count(`${dayBefore}T23:59:59Z`), seam.interventionReceipts({}).receipts.length);
  // The upper bounds of the offset are accepted: offset hour 23 and offset minute 59, with either sign. Each of
  // these instants falls on the UTC day before the receipt's day, so each count is all receipts.
  for (const text of [`${dayBefore}T23:59+23:59`, `${dayBefore}T00:00-23:59`, `${dayBefore}T12:00+05:59`]) {
    assert.equal(count(text), seam.interventionReceipts({}).receipts.length, `${text} must be accepted`);
  }

  // A time with no zone is never guessed.
  for (const text of ['2026-12-15T23:30', '2026-12-15T23:30:00', '2026-12-15T23:30:00.000', '2026-12-15T00:00']) refused(text);

  // Z, +00:00 and -05:00 give the exact instant: the receipt itself is included, one millisecond later is not.
  const local = (offsetHours, ms) => new Date(ms + offsetHours * 3600000).toISOString().slice(0, -1);
  const exact = [
    new Date(at).toISOString(),
    `${local(0, at)}+00:00`,
    `${local(-5, at)}-05:00`,
    `${local(5.5, at)}+05:30`
  ];
  const later = [
    new Date(at + 1).toISOString(),
    `${local(0, at + 1)}+00:00`,
    `${local(-5, at + 1)}-05:00`,
    `${local(5.5, at + 1)}+05:30`
  ];
  for (const text of exact) assert.ok(count(text) >= 1, `${text} must include the newest receipt`);
  for (const text of later) assert.equal(count(text), 0, `${text} must exclude receipts older than it`);
  runtime.stop();
}

test('sinceIso includes a whole-millisecond receipt only through its exact instant', async () => {
  const runtime = runtimeIn(sandboxAt('2026-12-15T23:59:59.500Z'));
  runtime.testSeam().setSmoothnessContract({ maxInteractionLatencyMs: 100, protectedElement: 'always', active: true });
  const tool = agentTool(runtime, 'get_intervention_receipts');
  for (const [sinceIso, expected] of [
    ['2026-12-15T23:59:59.49999Z', 1],
    ['2026-12-15T23:59:59.500000Z', 1],
    ['2026-12-16T05:29:59.500000+05:30', 1],
    ['2026-12-15T23:59:59.5001Z', 0],
    ['2026-12-15T18:59:59.500001-05:00', 0]
  ]) {
    assert.equal((await tool.execute({ sinceIso })).receipts.length, expected, sinceIso);
  }
  runtime.stop();
});

test('the sinceIso tool description states the field ranges and that any other string is refused', () => {
  const runtime = runtimeIn(sandboxAt('2026-12-15T12:00:00.000Z'));
  const description = agentTool(runtime, 'get_intervention_receipts').inputSchema.properties.sinceIso.description;
  for (const range of ['Hours and offset hours 00-23', 'minutes, seconds and offset minutes 00-59']) {
    assert.ok(description.includes(range), `the description must state the range: ${range}`);
  }
  assert.ok(description.includes('Any other string is refused'), 'the description must close the grammar');
  for (const shape of ['YYYY-MM-DD, a real calendar day read as UTC midnight', 'THH:MM, THH:MM:SS or THH:MM:SS.fraction',
    'a required Z, +HH:MM or -HH:MM']) {
    assert.ok(description.includes(shape), `the description must state the shape: ${shape}`);
  }
  runtime.stop();
});

test('receipt growth cannot stretch the protected Desk canvas', () => {
  const indexSource = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(
    indexSource,
    /\.stage \{[^}]*align-self:start;/,
    'the Desk stage must opt out of grid-row stretching so receipt history cannot enlarge its animated canvases'
  );
});
