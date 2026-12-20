import type {SourceDescription,SourceMarkup,SourceText} from '../../src/modules/peer-sync/project-source';
import {convertAsanaText} from '../../src/modules/peer-sync/providers/asana-html';
import {asanaNotes} from '../../src/modules/peer-sync/providers/asana-rich-text';
import {convertAzureHtml} from '../../src/modules/peer-sync/providers/azure-devops-html';
import {azureDescription} from '../../src/modules/peer-sync/providers/azure-devops-writeback';
import {githubText} from '../../src/modules/peer-sync/providers/github-text';
import {githubBody} from '../../src/modules/peer-sync/providers/github-writeback';
import {plainText} from '../../src/modules/peer-sync/providers/monday-values';
import {mondayLongText} from '../../src/modules/peer-sync/providers/monday-writeback';
import {redmineText} from '../../src/modules/peer-sync/providers/redmine-text';
import {redmineDescription} from '../../src/modules/peer-sync/providers/redmine-writeback';
import type {writingSources} from './project-source-writers';

// One description as people type it in each source, with the reading and the writing Taskcup uses for that markup.
type Form={markup:SourceMarkup['markup'];typed:string;read:(text:string)=>SourceText;write:(description:SourceDescription)=>string};
const markdown:Form={markup:'markdown',typed:'**Отгрузка** order_12.pdf\nПозвонить водителю\n\n* первый\n* второй',read:githubText,write:githubBody};
const projectKey='WH',azure='https://dev.azure.com/wh';

export const sourceDescriptions:Record<keyof typeof writingSources,Form>={
  github:markdown,gitlab:markdown,linear:markdown,youtrack:markdown,trello:markdown,clickup:markdown,
  redmine:{markup:'textile',typed:'h2. Отгрузка order_12.pdf\r\n\r\nПозвонить водителю\r\n\r\n* первый\r\n* второй',read:redmineText,
    write:description=>redmineDescription(description,'textile')},
  'azure-devops':{markup:'html',typed:'<div><b>Отгрузка</b> order_12.pdf</div><div>Позвонить водителю</div><ul><li>первый</li><li>второй</li></ul>',
    read:html=>convertAzureHtml(html,{projectKey,baseUrl:azure,attachments:new Map()}),write:description=>azureDescription(description,azure)},
  asana:{markup:'asana',typed:'<body><strong>Отгрузка</strong> order_12.pdf\nПозвонить водителю<ul><li>первый</li><li>второй</li></ul></body>',
    read:html=>convertAsanaText(html,null,{projectKey,baseUrl:'https://app.asana.com'}),write:asanaNotes},
  monday:{markup:'plain',typed:'Отгрузка order_12.pdf\nПозвонить водителю\n- первый\n- второй',read:plainText,write:description=>mondayLongText(description)!.text},
};
