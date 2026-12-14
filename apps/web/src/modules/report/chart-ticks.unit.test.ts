import { expect, it } from 'vitest';
import { chartTicks } from './Chart';

const context = {
  measureText: (label: string) => ({width: label.length * 6}) as TextMetrics,
};

it('prints only one tick for multiple observations on a calendar date', () => {
  const rows = ['11 авг.', '11 авг.', '12 авг.', '12 авг.', '17 авг.'].map((label, position) => ({
    label, position, values: [34 - position],
  }));
  const labels = chartTicks(rows, (index) => index * 90, false, 90, context).map(({label}) => label);
  expect(labels).toEqual(['11 авг.', '12 авг.', '17 авг.']);
});
