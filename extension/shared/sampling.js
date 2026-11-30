export const samplingFields = ['interval', 'threshold', 'versionVisual', 'versionText', 'slideVisual', 'slideText'];
export const samplingPresets = {
  balanced: { interval: 0.3, threshold: 0.03, versionVisual: 0.999, versionText: 0.98, slideVisual: 0.999, slideText: 0.99 },
  fast: { interval: 1, threshold: 0.03, versionVisual: 0.999, versionText: 0.98, slideVisual: 0.999, slideText: 0.99 },
  complete: { interval: 0.1, threshold: 0.02, versionVisual: 0.999, versionText: 0.98, slideVisual: 0.999, slideText: 0.99 },
};
export function validateSampling(value = {}) {
  return Object.fromEntries(samplingFields.map((key) => {
    const number = Number(value[key] ?? samplingPresets.balanced[key]);
    const [min, max] = key === 'interval' ? [0.03, 60] : [0, 1];
    if (!Number.isFinite(number) || number < min || number > max) throw new Error(`invalid sampling.${key} (${min}..${max})`);
    return [key, number];
  }));
}
