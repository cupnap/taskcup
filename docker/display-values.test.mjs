import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {parser} from 'typescript-eslint';
import {displayValues} from './display-values.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
const filename = 'display-values.fixture.tsx';
new RuleTester({
  languageOptions: {
    parser,
    parserOptions: {
      projectService: {allowDefaultProject: [filename], defaultProject: 'apps/web/tsconfig.json'},
      tsconfigRootDir: new URL('../', import.meta.url).pathname,
    },
  },
}).run('display-values', displayValues, {
  valid: [
    'declare const t: (key: string) => string; <div aria-roledescription={t("carousel")}>{t("next")}</div>',
    'declare const names: string[]; <div>{names.map(name => <span>{name}</span>)}</div>',
    '<input name="language" type="hidden" value="ru"/>',
  ].map(code => ({code, filename})),
  invalid: [
    '<div aria-roledescription="Carousel" />',
    '<div>{["Task list"]}</div>',
    '<button>{"Delete" as string}</button>',
    '<input type="submit" value="Save changes"/>',
  ].map(code => ({code, filename, errors: [{messageId: 'text'}]})),
});
