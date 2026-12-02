export function browserVideoSettings(profile = 'balanced') {
  switch (profile) {
    case 'balanced': return { maxSize: 1600, maxFps: 30, bitRateMbps: 8 };
    case 'clarity': return { maxSize: 1920, maxFps: 30, bitRateMbps: 12 };
    default: throw new Error('Choose a supported video quality.');
  }
}
