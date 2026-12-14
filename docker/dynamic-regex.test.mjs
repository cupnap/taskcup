import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {dynamicRegex} from './dynamic-regex.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
new RuleTester().run('dynamic-regex', dynamicRegex, {
  valid: [
    'const re = /^[а-я]-[0-9]+$/u;',
    'new RegExp("^fixed$");',
    'db.query("SELECT regexp_like($1, \'^[0-9]+$\')", [input]);',
    'db.query(`SELECT regexp_matches(coalesce(${input}, \'\'), \'[0-9]+\', \'g\')`);',
    'db.query("SELECT key !~ \'_\' FROM projects");',
    {code: 'const tql = "summary ~ " + JSON.stringify(input)', options: [{sql: false}]},
  ],
  invalid: [
    'new RegExp(pattern);',
    'globalThis["RegExp"](pattern);',
    'db.query("SELECT regexp_like($1,$2)", [input, pattern]);',
    'db.query("SELECT regexp_match($1, pattern) FROM patterns");',
    'db.query("SELECT regexp_like(coalesce($1, \'\'), ($2::text))");',
    'db.query(`SELECT key ~ ${pattern} FROM projects`);',
    'db.query("SELECT key!~$1 FROM projects");',
    'db.query("SELECT key ~ " + pattern + " FROM projects");',
    `db.query("SELECT key ~ '^' || $1 FROM projects");`,
  ].map(code => ({code, errors: [{messageId: 'bounded'}]})),
});
