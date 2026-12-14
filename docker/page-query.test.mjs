import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {pageQuery} from './page-query.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
new RuleTester().run('page-query', pageQuery, {
  valid:[
    `import {page} from './client'; page('/query?q=limit%3D5', cursor, {pageSize:5});`,
    `import {usePages} from '../../ui/hooks'; usePages(path + '?q=' + new URLSearchParams({limit:5}));`,
    `import {usePages} from '../../ui/hooks'; usePages('/search?' + new URLSearchParams({q, limitLabel}));`,
    `import {page} from './calendar'; page('/search?cursor=abc');`,
    `import {page} from './client'; function calendar(page) { page('/search?limit=5'); }`,
    `import {page} from './client'; page('/search?limitNote=5#?cursor=10');`,
  ],
  invalid:[
    `import {page} from './client'; page('/search?l%69mit=5');`,
    `import {page} from './client'; page('/search?cursor=stale&label=night');`,
    `import {usePages} from '../../ui/hooks'; usePages(enabled ? path + '?limit=10' : null);`,
    `import {usePages as pages} from '../../ui/hooks'; const path = api + '?' + new URLSearchParams({issueId,limit:'5'}).toString(); pages(path);`,
    `import {useBoardPages} from '../boards/api'; useBoardPages(\`/boards/\${id}?cursor=stored\`, version);`,
  ].map(code => ({code,errors:[{messageId:'managed'}]})),
});
