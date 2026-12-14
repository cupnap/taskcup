import type { WebFeature } from './feature';
const files = import.meta.glob<{ default: WebFeature }>(
  './modules/*/feature.tsx',
  { eager: true },
);
export const features = Object.values(files).map((file) => file.default);
