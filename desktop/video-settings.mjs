export function browserVideoSettings(profile = 'balanced') {
  switch (profile) {
    case 'balanced': return { maxSize: 1600, maxFps: 30, bitRateMbps: 8 };
    case 'clarity': return { maxSize: 1920, maxFps: 30, bitRateMbps: 12 };
    case 'motion': return { maxSize: 1920, maxFps: 60, bitRateMbps: 16 };
    case 'uhd': return { maxSize: 3840, maxFps: 30, bitRateMbps: 24 };
    case 'uhd-motion': return { maxSize: 3840, maxFps: 60, bitRateMbps: 40 };
    default: throw new Error('Choose a supported video quality.');
  }
}
