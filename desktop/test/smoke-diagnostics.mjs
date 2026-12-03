const stages = new Set([
  'native-fixture-help', 'electron-process', 'app-ready', 'app-ready-setup',
  'owned-lifecycle-races', 'utility-start', 'utility-readiness', 'utility-idle',
  'utility-idle-retirement', 'renderer-create', 'renderer-load', 'renderer-actions',
  'renderer-validation', 'synthetic-stop-confirmation-ipc', 'utility-shutdown',
  'result-write', 'electron-cleanup',
]);
// Never serialize raw exceptions, stdout/stderr, environment, or local paths.
export function smokeFailure(record, error, phase = 'electron-process', lastStage) {
  const stage = [record?.stage, lastStage, phase].find(value => stages.has(value)) ?? 'electron-process';
  return { passed: false, stage,
    category: record?.category === 'assertion' ? 'assertion' : error?.killed ? 'timeout' : 'runtime',
    exitCode: Number.isSafeInteger(error?.code) ? error.code : null,
    signal: ['SIGTERM', 'SIGKILL', 'SIGABRT', 'SIGSEGV'].includes(error?.signal) ? error.signal : null,
    actualHostShellLaunched: false, screenCapture: false, permissionApis: false };
}


// Electron's Windows entry point tests whether this variable exists, even when
// empty. GUI smoke children must delete every casing, rather than set it to ''.
export function electronUiEnvironment(input) {
  return Object.fromEntries(Object.entries(input).filter(([name]) => name.toUpperCase() !== 'ELECTRON_RUN_AS_NODE'));
}
