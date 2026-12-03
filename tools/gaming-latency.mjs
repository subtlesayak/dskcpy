import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const minimumTrials = 100;
const transports = ['local', 'usb', 'wired-lan', 'wifi', 'private-remote', 'external-display'];
const markers = ['switch-led', 'sensor', 'visible-press', 'visible-motion'];
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const frame = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === 'string' && value.trim().length > 0;
const rounded = value => Math.round(value * 1000) / 1000;
const diagnosticFields = ['decodedFrames', 'droppedFrames', 'medianRttMs', 'medianDecodeAckMs', 'meanVideoJitterBufferMs'];
const validDiagnostics = value => value && typeof value === 'object' && !Array.isArray(value)
  && Object.entries(value).every(([key, count]) => diagnosticFields.includes(key)
    && Number.isFinite(count) && count >= 0 && (!key.endsWith('Frames') || Number.isSafeInteger(count)));
const validIntervals = values => Array.isArray(values) && values.every(positive);

function percentiles(sorted) {
  if (!sorted.length) return null;
  const mid = sorted.length / 2;
  return {
    median: sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2,
    p95: sorted[Math.ceil(.95 * sorted.length) - 1],
  };
}

function summarize(run) {
  const fail = message => { throw Error(`${run?.label || 'Run'}: ${message}`); };
  if (!text(run?.label) || !transports.includes(run.transport) || !positive(run.cameraFps) || !positive(run.refreshHz)
      || !Array.isArray(run.trials) || !run.trials.length) fail('provide a label, transport, camera and display rates, and trials');
  if (!text(run.inputDevice) || !markers.includes(run.inputMarker)) fail('identify the input device and the physical marker');
  if (run.transport !== 'local' && (!text(run.receiver) || !text(run.codec) || !/^\d+x\d+$/.test(run.resolution || '')
      || !positive(run.streamFps) || typeof run.gamingMode !== 'boolean' || !text(run.network))) {
    fail('identify the receiver, codec, resolution, capped stream FPS, Gaming mode and network');
  }

  const frameMs = 1000 / run.cameraFps;
  const { label, transport, cameraFps, refreshHz, inputDevice, inputMarker,
    receiver, codec, resolution, streamFps, gamingMode, network,
    trials, cameraFrameTimestampsMs, frameIntervalsMs, diagnostics } = run;
  const configuration = { label, transport, cameraFps, refreshHz, inputDevice, inputMarker,
    ...(transport !== 'local' && { receiver, codec, resolution, streamFps, gamingMode, network }) };
  if (cameraFrameTimestampsMs !== undefined && (!Array.isArray(cameraFrameTimestampsMs)
      || cameraFrameTimestampsMs.length < 2 || !cameraFrameTimestampsMs.every((value, index, values) =>
        Number.isFinite(value) && (index === 0 || value > values[index - 1])))) {
    fail('camera frame timestamps must be strictly increasing milliseconds');
  }
  let cameraTimingUncertaintyMs = frameMs;
  const deltas = [];
  let last = -1;
  for (const row of run.trials) {
    if (!Array.isArray(row) || row.length !== 2 || !frame(row[0]) || row[0] <= last) fail('trials must have strictly increasing input frames');
    const [input, output] = row;
    if (output !== null) {
      if (!frame(output) || output < input) fail('output must be at or after input, or null for a missed response');
      if (cameraFrameTimestampsMs) {
        if (input === 0 || output >= cameraFrameTimestampsMs.length) fail('each camera mark needs a timestamp and a preceding frame');
        const timestamps = cameraFrameTimestampsMs;
        cameraTimingUncertaintyMs = Math.max(cameraTimingUncertaintyMs,
          timestamps[input] - timestamps[input - 1], timestamps[output] - timestamps[output - 1]);
        deltas.push(timestamps[output] - timestamps[input]);
      } else {
        deltas.push((output - input) * frameMs);
      }
    } else if (cameraFrameTimestampsMs && (input === 0 || input >= cameraFrameTimestampsMs.length)) {
      fail('each camera mark needs a timestamp and a preceding frame');
    }
    last = output ?? input;
  }
  const stats = percentiles(deltas.sort((left, right) => left - right));
  if (frameIntervalsMs !== undefined && (!validIntervals(frameIntervalsMs) || !frameIntervalsMs.length)) {
    fail('frame-pacing samples must be positive milliseconds');
  }
  if (diagnostics !== undefined && !validDiagnostics(diagnostics)) fail('invalid receiver diagnostic counters');
  const pacing = frameIntervalsMs
    ? percentiles([...frameIntervalsMs].sort((left, right) => left - right))
    : null;
  return {
    configuration,
    trialsRecorded: trials.length,
    responsesObserved: deltas.length,
    missedResponses: trials.length - deltas.length,
    cameraFrameMs: frameMs,
    cameraTimingUncertaintyMs,
    cameraTimeSource: cameraFrameTimestampsMs ? 'frame-timestamps' : 'fixed-rate-frame-count',
    inputToPhotonMs: stats,
    framePacingMs: pacing && { ...pacing, intervalsObserved: frameIntervalsMs.length },
    diagnostics: diagnostics || null,
  };
}

function comparison(local, remote) {
  const reference = ['usb', 'wired-lan'].includes(remote.configuration.transport);
  const matched = local.configuration.refreshHz === remote.configuration.refreshHz
    && local.configuration.inputDevice === remote.configuration.inputDevice && local.configuration.inputMarker === remote.configuration.inputMarker;
  const bound = local.cameraTimingUncertaintyMs + remote.cameraTimingUncertaintyMs;
  const interval = 1000 / local.configuration.refreshHz;
  const target = reference ? { median: interval, p95: interval * 2 } : null;
  const added = local.inputToPhotonMs && remote.inputToPhotonMs && {
    median: remote.inputToPhotonMs.median - local.inputToPhotonMs.median,
    p95: remote.inputToPhotonMs.p95 - local.inputToPhotonMs.p95,
  };
  let verdict = 'comparison-only';
  if (reference) {
    if (!matched || !['switch-led', 'sensor'].includes(local.configuration.inputMarker) || !added
        || Math.min(local.responsesObserved, remote.responsesObserved) < minimumTrials || local.missedResponses || remote.missedResponses) {
      verdict = 'insufficient-evidence';
    } else if (added.median + bound <= target.median && added.p95 + bound <= target.p95) {
      verdict = 'target-met';
    } else if (added.median - bound > target.median || added.p95 - bound > target.p95) {
      verdict = 'target-missed';
    } else verdict = 'within-camera-uncertainty';
  }
  return { comparisonMatchesInputAndRefresh: matched, addedPercentilesMs: added, combinedFrameUncertaintyMs: bound, targetMs: target, verdict };
}

export function reportGamingLatency(input) {
  if (!text(input?.build) || !text(input.workload) || !text(input.host) || input.baseline?.transport !== 'local'
      || !Array.isArray(input.streamed) || !input.streamed.length || input.streamed.some(run => run?.transport === 'local')) {
    throw Error('Provide an exact build, workload, host, local baseline and at least one streamed run');
  }
  const baseline = summarize(input.baseline);
  const results = input.streamed.map(run => summarize(run));
  return { build: input.build, workload: input.workload, host: input.host, minimumTrialsForVerdict: minimumTrials, baseline,
    streamed: results.map(run => ({ ...run, comparison: comparison(baseline, run) })) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error('Usage: node tools/gaming-latency.mjs measurement.json');
    const report = reportGamingLatency(JSON.parse(await readFile(process.argv[2], 'utf8')));
    console.log(JSON.stringify(report, (_, value) => typeof value === 'number' ? rounded(value) : value, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
