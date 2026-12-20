import tseslint from 'typescript-eslint';
import { zodPrototypeKeys } from './docker/zod-prototype-keys.mjs';
import { sourceAssignees } from './docker/source-assignees.mjs';
import { sourceEnums } from './docker/source-enums.mjs';
import { sourceLabels } from './docker/source-labels.mjs';
import { displayValues } from './docker/display-values.mjs';
import { outboundClient } from './docker/outbound-client.mjs';
import { filePicker } from './docker/file-picker.mjs';
import { dateInput } from './docker/date-input.mjs';
import { noParallelClient } from './docker/no-parallel-client.mjs';
import { commentAudiences } from './docker/comment-audiences.mjs';
import { issueScreenWrites } from './docker/issue-screen-writes.mjs';
import { issueTransferWrites } from './docker/issue-transfer-writes.mjs';
import { dynamicRegex } from './docker/dynamic-regex.mjs';
import { issueLinks } from './docker/issue-links.mjs';
import { sizeLimits } from './docker/size-limits.mjs';
import { auditReads } from './docker/audit-reads.mjs';
import { requestBody } from './docker/request-body.mjs';
import { pageQuery } from './docker/page-query.mjs';
import { e2eScreenshots } from './docker/e2e-screenshots.mjs';
import { bilingualDictionary } from './docker/bilingual-dictionary.mjs';

const historyTable = /(?:(?:"[^"]+"|\w+)\s*\.\s*)?(?:"issue_history"|issue_history\b)/.source;
const historyWrite = new RegExp(
  String.raw`\b(?:insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+(?:only\s+)?${historyTable}|\bcopy\s+${historyTable}(?:\s*\([^)]*\))?\s+from\b`,
  'i',
);
const issueHistoryWrites = {
  meta: {type:'problem', schema:[], messages:{
    write:'Write issue history via recordIssueChanges from the issues module.',
  }},
  create(context) {
    function inspect(node, value) {
      if (typeof value === 'string' && historyWrite.test(value.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, ' ')))
        context.report({node, messageId:'write'});
    }
    return {
      Literal(node) { inspect(node, node.value); },
      TemplateElement(node) { inspect(node, node.value.cooked); },
    };
  },
};

const webRules = {rules:{'display-values':displayValues,'file-picker':filePicker,'date-input':dateInput,'issue-links':issueLinks,
  'page-query':pageQuery}};
const clusterProbe = /\bpg_(?:stat_activity|locks)\b/;
const ownDatabase = /current_database\(\)|\bdatname\s*=|pg_backend_pid\(\)/;
const clusterProbes = {
  meta: {type:'problem', schema:[], messages:{
    probe:'Test databases share a PostgreSQL cluster: scope pg_stat_activity and pg_locks to current_database().',
  }},
  create(context) {
    function inspect(node, value) {
      if (typeof value === 'string' && clusterProbe.test(value) && !ownDatabase.test(value))
        context.report({node, messageId:'probe'});
    }
    return {
      Literal(node) { inspect(node, node.value); },
      TemplateLiteral(node) { inspect(node, node.quasis.map(quasi => quasi.value.cooked).join('${}')); },
    };
  },
};

export default [
  {ignores:['**/node_modules/**','**/dist/**','.pnpm-store/**','test-results/**','coverage/**','playwright-report/**']},
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions:{
      parser:tseslint.parser,
      parserOptions:{project:['./apps/api/tsconfig.json','./apps/web/tsconfig.json','./packages/shared/tsconfig.json','./tsconfig.tools.json'],tsconfigRootDir:import.meta.dirname},
    },
    plugins:{'@typescript-eslint':tseslint.plugin},
    rules:{
      '@typescript-eslint/await-thenable':'error',
      '@typescript-eslint/no-for-in-array':'error',
      '@typescript-eslint/no-duplicate-type-constituents':'error',
      '@typescript-eslint/no-base-to-string':'error',
      '@typescript-eslint/no-misused-spread':'error',
      '@typescript-eslint/no-unnecessary-type-arguments':'error',
      '@typescript-eslint/only-throw-error':'error',
      '@typescript-eslint/no-unused-vars':['error',{argsIgnorePattern:'^_',varsIgnorePattern:'^_'}],
      'no-debugger':'error',
    },
  },
  {
    files:['{apps,packages,clients,plugins,docker}/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}'],
    ignores:['**/*.{test,spec}.*','**/test/**','**/tests/**'],
    plugins:{localization:{rules:{'bilingual-dictionary':bilingualDictionary}}},
    rules:{'localization/bilingual-dictionary':'error'},
  },
  {
    files:['{apps/api,packages/shared}/src/modules/{peer-sync,import}/**/*.ts'],
    plugins:{imports:{rules:{'zod-prototype-keys':zodPrototypeKeys}}},
    rules:{'imports/zod-prototype-keys':'error'},
  },
  {
    files:['apps/api/src/modules/peer-sync/providers/**/*.ts'],
    plugins:{sources:{rules:{enums:sourceEnums,labels:sourceLabels,assignees:sourceAssignees}}},
    rules:{'sources/enums':'error','sources/labels':'error','sources/assignees':'error'},
  },
  {
    files:['apps/api/src/modules/peer-sync/providers/jira-*.ts'],
    rules:{'sources/labels':'off'},
  },
  {
    files:['apps/api/src/**/*.ts'],
    plugins:{taskcup:{rules:{
      'no-parallel-client':noParallelClient, 'issue-history-writes':issueHistoryWrites, 'outbound-client':outboundClient,
      'issue-screen-writes':issueScreenWrites, 'issue-transfer-writes':issueTransferWrites, 'comment-audiences':commentAudiences,
      'request-body':requestBody,
    }}},
    rules:{'taskcup/no-parallel-client':'error', 'taskcup/issue-screen-writes':'error', 'taskcup/comment-audiences':'error', 'taskcup/request-body':'error'},
  },
  {
    // The document parser service is plain JavaScript; it is typed through the API project for this rule.
    files:['apps/api/src/**/*.mjs'],
    languageOptions:{parser:tseslint.parser,parserOptions:{project:['./apps/api/tsconfig.json'],tsconfigRootDir:import.meta.dirname}},
    plugins:{'@typescript-eslint':tseslint.plugin},
  },
  {
    files:['apps/api/src/**/*.{ts,mjs}','apps/web/src/**/*.{ts,tsx}'],
    // A promise returned from try/finally outlives the cleanup: a file or client is released while still in use.
    rules:{'@typescript-eslint/return-await':['error','error-handling-correctness-only']},
  },
  {
    files:['apps/api/src/**/*.ts'],
    ignores:['apps/api/src/modules/audit/**','apps/api/src/core/audit.ts'],
    plugins:{audit:{rules:{'audit-reads':auditReads}}},
    rules:{'audit/audit-reads':'error'},
  },
  {
    files:['apps/api/src/**/*.ts'],
    ignores:['apps/api/src/core/outbound.ts'],
    rules:{'taskcup/outbound-client':'error'},
  },
  {
    files:['apps/api/src/**/*.ts','apps/web/src/**/*.{ts,tsx}','packages/shared/src/**/*.ts'],
    ignores:['**/*.test.{ts,tsx}'],
    plugins:{'regex-safety':{rules:{'dynamic-regex':dynamicRegex}}},
    rules:{'regex-safety/dynamic-regex':['error',{sql:false}]},
  },
  {
    files:['apps/api/src/**/*.ts'],
    ignores:['apps/api/src/core/safe-regex.ts'],
    rules:{'regex-safety/dynamic-regex':['error',{sql:true}]},
  },
  {
    files:['apps/api/src/**/*.ts'],
    ignores:['apps/api/src/modules/issues/**'],
    rules:{'taskcup/issue-history-writes':'error'},
  },
  {
    files:['apps/api/src/modules/**/*.ts','apps/api/src/core/**/*.ts'],
    rules:{'taskcup/issue-transfer-writes':'error'},
  },
  {
    files:['apps/api/test/**/*.ts'],
    plugins:{taskcup:{rules:{'cluster-probes':clusterProbes}}},
    rules:{'taskcup/cluster-probes':'error'},
  },
  {
    files:['e2e/**/*.ts'],
    ignores:['e2e/screenshots.ts'],
    plugins:{'e2e-evidence':{rules:{screenshots:e2eScreenshots}}},
    rules:{'e2e-evidence/screenshots':'error'},
  },
  {
    files:['e2e/**/*.spec.ts'],
    ignores:['e2e/lifecycle.spec.ts','e2e/vcs.spec.ts'],
    rules:{
      'no-restricted-imports':['error',{paths:[{name:'@playwright/test',importNames:['test'],
        message:'Parallel browser workers take their own administrator from ./fixtures.'}]}],
      'no-restricted-syntax':['error',{selector:"Literal[value='/api/auth/setup']",
        message:'Only lifecycle.spec.ts performs the first-run setup; others sign in with a fixture account.'}],
    },
  },
  {
    files:['apps/web/src/**/*.tsx'],
    plugins:{taskcup:webRules},
    rules:{'taskcup/display-values':'error'},
  },
  {
    files:['apps/web/src/**/*.{tsx,jsx}'],
    ignores:['apps/web/src/ui/FilePicker.tsx'],
    plugins:{taskcup:webRules},
    rules:{'taskcup/file-picker':'error'},
  },
  {
    files:['apps/web/src/**/*.{tsx,jsx}'],
    ignores:['apps/web/src/ui/DateInput.tsx'],
    plugins:{taskcup:webRules},
    rules:{'taskcup/date-input':'error'},
  },
  {
    files:['apps/web/src/**/*.{tsx,jsx}'],
    rules:{'no-restricted-syntax':['error',{
      selector:"JSXOpeningElement:has(JSXAttribute[name.name='srcDoc']):has(JSXAttribute[name.name='sandbox'][value.value=/allow-scripts/])",
      message:'A srcdoc frame inherits the application CSP, so its scripts never run. Load scripted frames from /attachment-frame (apps/web/frame-shell.ts).'}]},
  },
  {
    files:['apps/web/src/**/*.{ts,tsx}'],
    ignores:['apps/web/src/modules/issues/api.ts','**/*.test.{ts,tsx}'],
    plugins:{taskcup:webRules},
    rules:{'taskcup/issue-links':'error','taskcup/page-query':'error'},
  },
  {
    // A description written back to a source carries Taskcup addresses of files, issues and people. Only the converters of
    // providers/writeback-text.ts give them source addresses or refuse the write, so writers render nothing themselves.
    files:['apps/api/src/modules/peer-sync/providers/*-writeback.ts'],
    rules:{
      'no-restricted-imports':['error',{paths:[{name:'@taskcup/shared',
        importNames:['documentToMarkdown','documentToText','documentToHtml','documentToWiki','documentToAdf','markdownToDocument'],
        message:'Render a written description with sourceMarkdown, sourceHtml, sourcePlainText or sourceDocument from ./writeback-text.'}]}],
      'no-restricted-syntax':['error',
        ...["MemberExpression[property.name='document'][object.property.name='description']","MemberExpression[property.name='document'][object.name='description']",
          "VariableDeclarator[init.property.name='description'] > ObjectPattern","VariableDeclarator[init.name='description'] > ObjectPattern"]
          .map(selector=>({selector,message:'Read a written description through ./writeback-text, which maps its files to the source.'}))],
    },
  },
  {
    files:['apps/web/src/**/*.worker.ts'],
    rules:{'no-restricted-imports':['error',{paths:[{name:'@taskcup/shared',
      message:'Workers have no DOM: import a DOM-free subpath such as @taskcup/shared/proof-of-work.'}]}]},
  },
  ...sizeLimits,
];
