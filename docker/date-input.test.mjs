import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {parser} from 'typescript-eslint';
import {dateInput} from './date-input.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
new RuleTester({
  languageOptions: {
    parser,
    parserOptions: {
      projectService: {allowDefaultProject: ['date-rule.fixture.tsx'], defaultProject: 'apps/web/tsconfig.json'},
      tsconfigRootDir: new URL('../', import.meta.url).pathname,
    },
  },
}).run('date-input', dateInput, {
  valid: [
    '<DateInput label="Estimated date" kind="date"/>',
    '<input type="text"/>',
    'const types = {plain: "text", count: "number"} as const; declare const kind: keyof typeof types; <input type={types[kind]}/>',
    'declare const required: boolean; <input type={required ? "text" : "radio"}/>',
  ].map(code => ({code, filename: 'date-rule.fixture.tsx'})),
  invalid: [
    '<input type="date"/>',
    '<Input type={`datetime-local`}/>',
    'const kind: string = "date"; <input type={kind}/>',
    'const types = {date: "date", datetime: "datetime-local"}; declare const kind: keyof typeof types; <input type={types[kind]}/>',
    'declare const date: boolean; <Input type={date ? "date" : "text"}/>',
    '<Input type={"date" + "time-local"}/>',
    'const variable = "time"; <input type={`${variable}`}/>',
  ].map(code => ({code, filename: 'date-rule.fixture.tsx', errors: [{messageId: 'shared'}]})),
});
