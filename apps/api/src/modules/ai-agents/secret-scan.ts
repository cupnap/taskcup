import {decodePrint, PrintIndex, printOf, type PrintEntry, type PrintKey} from './secret-prints';
import {ScanBudget, ScanBudgetExceeded, someView} from './secret-views';

export type ScanOperation = 'contains' | 'redact' | 'instructions';
export type ScanItem = {op: ScanOperation; text: string};
export type ScanRequest = {
  // Checks of different owners take turns: people and agent runs of each project.
  owner: string;
  key: PrintKey; current: [name: string, value: string][]; retired: string[]; items: ScanItem[];
};
// null: the text needs more work than one check may spend, so nothing is known about it.
export type ScanResult = boolean | string | null;
// A check ends with its signal or after waitMs in the queue; null waits for as long as it takes.
export type ScanWait = {signal?: AbortSignal; waitMs?: number | null};
export type SecretScan = (request: ScanRequest) => Promise<ScanResult[]>;

export const hiddenValue = '…';
export const referencePattern = /(\{\{secret\.[a-z][a-z0-9_-]{0,62}\}\})/;
type Source = {reference: string | null};
type Index = PrintIndex<Source>;

export function scanSecrets({key, current, retired, items}: Omit<ScanRequest, 'owner'>): ScanResult[] {
  const entries: PrintEntry<Source>[] = [];
  for (const [name, value] of current) {
    const source = {reference: '{{secret.' + name + '}}'};
    for (const form of new Set([value, value.normalize('NFC')])) entries.push({print: printOf(form, key), value: source});
  }
  for (const encoded of retired) {
    const print = decodePrint(encoded);
    if (print) entries.push({print, value: {reference: null}});
  }
  const index = new PrintIndex(key, entries);
  const references = new Set(current.map(([name]) => '{{secret.' + name + '}}'));
  return items.map(item => index.empty ? (item.op === 'contains' ? false : item.text) : run(item, index, references));
}

export const inlineScan: SecretScan = request => Promise.resolve(scanSecrets(request));

// A reference to a configured secret is public text; the value it names is matched everywhere else.
function parts(text: string, references: ReadonlySet<string>) {
  return text.split(referencePattern).map(part => ({part, reference: references.has(part)}));
}

function run(item: ScanItem, index: Index, references: ReadonlySet<string>): ScanResult {
  const budget = new ScanBudget(item.text.length);
  try {
    const pieces = parts(item.text, references);
    if (item.op === 'contains') return pieces.some(({part, reference}) => !reference && found(part, index, budget));
    return pieces.map(({part, reference}) => reference ? part : replace(part, index, item.op === 'instructions', budget)).join('');
  } catch (error) {
    if (!(error instanceof ScanBudgetExceeded)) throw error;
    return null;
  }
}

const found = (text: string, index: Index, budget: ScanBudget) => someView(text, budget, view => index.some(view, budget));

function replace(text: string, index: Index, instructions: boolean, budget: ScanBudget) {
  let result = '';
  let cursor = 0;
  for (const {start, end, value, ambiguous} of index.spans(text, budget)) {
    result += text.slice(cursor, start) + (instructions && !ambiguous && value.reference ? value.reference : hiddenValue);
    cursor = end;
  }
  result += text.slice(cursor);
  // Encoded forms have no position in the original text: the whole piece is hidden.
  return !instructions && found(result, index, budget) ? hiddenValue : result;
}
