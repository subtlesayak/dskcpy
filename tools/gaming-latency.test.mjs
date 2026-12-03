import assert from 'node:assert/strict';
import test from 'node:test';
import { reportGamingLatency } from './gaming-latency.mjs';

const trials = count => Array.from({ length: 100 }, (_, index) => [300 * index, 300 * index + count]);
const baseline = { label: 'Local', transport: 'local', cameraFps: 240, refreshHz: 60,
  inputDevice: 'Wired mouse', inputMarker: 'switch-led', trials: trials(4) };
const streamed = { ...baseline, label: 'USB gaming', transport: 'usb', receiver: 'Synthetic browser configuration',
  codec: 'H.264', resolution: '1600x900', streamFps: 60, gamingMode: true, network: 'USB', trials: trials(5) };
const report = (...runs) => reportGamingLatency({ build: 'test-build', workload: 'test', host: 'test', baseline, streamed: runs });

test('frame marks produce input-to-photon and separate frame-pacing and transport diagnostics', () => {
  const { baseline: local, streamed: [result] } = report({ ...streamed, frameIntervalsMs: [15, 16, 20, 16],
    diagnostics: { decodedFrames: 120, droppedFrames: 2, medianDecodeAckMs: 17, meanVideoJitterBufferMs: 4 } });
  assert.equal(local.inputToPhotonMs.median, 4 * 1000 / 240);
  assert.ok(Math.abs(result.inputToPhotonMs.p95 - 5 * 1000 / 240) < 1e-9);
  assert.equal(result.comparison.targetMs.p95, 2000 / 60);
  assert.equal(result.comparison.combinedFrameUncertaintyMs, 2000 / 240);
  assert.equal(result.comparison.verdict, 'target-met');
  assert.deepEqual(result.framePacingMs, { median: 16, p95: 20, intervalsObserved: 4 });
  assert.equal(result.diagnostics.droppedFrames, 2);
});

test('the verdict accounts for camera resolution and reports wireless runs separately', () => {
  const results = report({ ...streamed, trials: trials(8) }, { ...streamed, trials: trials(17) },
    { ...streamed, transport: 'private-remote', trials: trials(30) }).streamed;
  assert.deepEqual(results.map(x => x.comparison.verdict), ['within-camera-uncertainty', 'target-missed', 'comparison-only']);
  assert.equal(results[2].comparison.targetMs, null);
});

test('the p95 is the nearest-rank sample and can miss the target when the median is within it', () => {
  const rows = trials(5);
  for (let index = 94; index < rows.length; index++) rows[index][1] = rows[index][0] + 20;
  const [result] = report({ ...streamed, trials: rows }).streamed;
  assert.ok(Math.abs(result.comparison.addedPercentilesMs.median - 1000 / 240) < 1e-9);
  assert.ok(result.comparison.addedPercentilesMs.p95 > 60);
  assert.equal(result.comparison.verdict, 'target-missed');
});

test('missed trials, different input or refresh, and small samples cannot claim the target', () => {
  const missed = trials(5); missed[0][1] = null;
  const runs = report({ ...streamed, trials: missed }, { ...streamed, refreshHz: 120 },
    { ...streamed, inputMarker: 'visible-press' }, { ...streamed, trials: [[0, 7]] }).streamed;
  assert.equal(runs[0].missedResponses, 1);
  assert.equal(runs[0].trialsRecorded, 100);
  assert.ok(runs.every(run => run.comparison.verdict === 'insufficient-evidence'));
});

test('rejects ambiguous camera frame ordering and impossible counters', () => {
  assert.throws(() => report({ ...streamed, trials: [[10, 9]] }), /at or after/);
  assert.throws(() => report({ ...streamed, trials: [[10, 18], [12, 15]] }), /increasing/);
  assert.throws(() => report({ ...streamed, diagnostics: { droppedFrames: .2 } }), /invalid receiver/);
});

test('acquisition timestamps measure a missing camera frame and widen the wired verdict uncertainty', () => {
  const cameraFrameTimestampsMs = Array.from({ length: 30006 }, (_, index) =>
    index * 1000 / 240 + 12 * Math.floor(index / 300));
  const rows = trials(5).map(([input, output]) => [input + 300, output + 300]);
  const [result] = report({ ...streamed, trials: rows, cameraFrameTimestampsMs }).streamed;
  assert.equal(result.cameraTimeSource, 'frame-timestamps');
  assert.ok(Math.abs(result.inputToPhotonMs.median - 5000 / 240) < 1e-9);
  assert.ok(Math.abs(result.comparison.combinedFrameUncertaintyMs - (2000 / 240 + 12)) < 1e-9);
  assert.equal(result.comparison.verdict, 'within-camera-uncertainty');
  assert.equal(result.configuration.cameraFrameTimestampsMs, undefined);

  const [gap] = report({ ...streamed, trials: [[1, 3]], cameraFrameTimestampsMs: [0, 4, 8, 20] }).streamed;
  assert.equal(gap.inputToPhotonMs.median, 16);
  assert.equal(gap.cameraTimingUncertaintyMs, 12);
  assert.throws(() => report({ ...streamed, trials: [[1, 3]], cameraFrameTimestampsMs: [0, 4, 4, 20] }),
    /strictly increasing/);
  assert.throws(() => report({ ...streamed, trials: [[0, 1]], cameraFrameTimestampsMs: [0, 4] }),
    /preceding frame/);
  assert.throws(() => report({ ...streamed, trials: [[2, null]], cameraFrameTimestampsMs: [0, 4] }),
    /preceding frame/);
});

test('matching visible presses or motion give timing estimates but cannot qualify a wired target', () => {
  for (const inputMarker of ['visible-press', 'visible-motion']) {
    const [result] = reportGamingLatency({ build: 'test-build', workload: 'test', host: 'test',
      baseline: { ...baseline, inputMarker },
      streamed: [{ ...streamed, inputMarker }] }).streamed;
    assert.equal(result.comparison.comparisonMatchesInputAndRefresh, true);
    assert.ok(result.comparison.addedPercentilesMs.median > 0);
    assert.equal(result.comparison.verdict, 'insufficient-evidence');
  }
});

test('optional playback pacing and counters stay distinct from camera timing', () => {
  const [result] = report({ ...streamed, frameIntervalsMs: [16, 16, 19],
    diagnostics: { decodedFrames: 98, droppedFrames: 2, medianRttMs: 11 } }).streamed;
  assert.deepEqual(result.framePacingMs, { median: 16, p95: 19, intervalsObserved: 3 });
  assert.equal(result.diagnostics.medianRttMs, 11);
  assert.equal(result.comparison.verdict, 'target-met');
});
