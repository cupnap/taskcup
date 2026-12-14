import {expect, it} from 'vitest';
import {proofFraction, proofMilestone} from './LoginProof';

it('announces proof progress only at quarter milestones', () => {
  const steps = [0, 0.01, 0.24, 0.25, 0.3, 0.49, 0.5, 0.74, 0.75, 0.9, 0.99, 1].map(proofMilestone);
  expect(steps).toEqual([0, 0, 0, 25, 25, 25, 50, 50, 75, 75, 75, 75]);
  expect(new Set(steps).size).toBe(4);
});

it('keeps the visible share below completion until the proof is solved', () => {
  expect(proofFraction(0, 20)).toBe(0);
  expect(proofFraction(2 ** 40, 20)).toBe(0.99);
  const shares = [0, 1, 2 ** 10, 2 ** 18, 2 ** 20, 2 ** 22, 2 ** 26].map(tried => proofFraction(tried, 20));
  expect(shares).toEqual([...shares].sort((a, b) => a - b));
});
