import {peerFixedSiteBases,type PeerSite} from '@taskcup/shared';
import type {MessageKey} from '../../i18n';

type Provider=PeerSite['provider'];
type Address={hint:MessageKey;defaultValue?:string;placeholder?:string};
type SiteForm={
  address?:Address;
  fixedAddress?:{baseUrl:string;note?:MessageKey};
  tokenLabel?:MessageKey;
  tokenHint?:MessageKey;
  writebackHint?:MessageKey;
  apiKey?:boolean;
};

const jiraAddress:Address={hint:'peer-sync.addressHelp'};
const siteForms:Record<Exclude<Provider,'taskcup'>,SiteForm>={
  'jira-cloud':{address:jiraAddress},
  'jira-data-center':{address:jiraAddress},
  github:{address:{hint:'peer-sync.githubAddressHelp',defaultValue:'https://api.github.com'},tokenHint:'peer-sync.githubTokenHelp',
    writebackHint:'peer-sync.githubWritebackHelp'},
  trello:{address:{hint:'peer-sync.trelloAddressHelp',defaultValue:'https://api.trello.com'},apiKey:true,writebackHint:'peer-sync.trelloWritebackHelp'},
  'azure-devops':{address:{hint:'peer-sync.azureAddressHelp'},tokenLabel:'peer-sync.personalToken',tokenHint:'peer-sync.personalTokenHelp',
    writebackHint:'peer-sync.azureWritebackHelp'},
  linear:{address:{hint:'peer-sync.linearAddressHelp'},writebackHint:'peer-sync.linearWritebackHelp'},
  youtrack:{address:jiraAddress,writebackHint:'peer-sync.youtrackWritebackHelp'},
  monday:{address:{hint:'peer-sync.mondayAddressHelp',placeholder:'https://company.monday.com'},tokenHint:'peer-sync.mondayTokenHelp',
    writebackHint:'peer-sync.mondayWritebackHelp'},
  redmine:{address:{hint:'peer-sync.redmineAddressHelp'},tokenLabel:'peer-sync.redmineToken',tokenHint:'peer-sync.redmineTokenHelp',
    writebackHint:'peer-sync.redmineWritebackHelp'},
  clickup:{fixedAddress:{baseUrl:peerFixedSiteBases.clickup},tokenHint:'peer-sync.clickupTokenHelp',writebackHint:'peer-sync.clickupWritebackHelp'},
  gitlab:{address:{hint:'peer-sync.gitlabAddressHelp'},tokenHint:'peer-sync.gitlabTokenHelp',writebackHint:'peer-sync.gitlabWritebackHelp'},
  asana:{fixedAddress:{baseUrl:peerFixedSiteBases.asana,note:'peer-sync.asanaHelp'},writebackHint:'peer-sync.asanaWritebackHelp'},
};

export const siteProviders:Provider[]=[...Object.keys(siteForms) as Provider[],'taskcup'];

export function siteForm(provider:Provider):SiteForm {
  return provider==='taskcup'?{}:siteForms[provider];
}

export function oauthMethod(provider:Provider) {
  if (provider==='taskcup') return 'taskcup-oauth' as const;
  if (provider.startsWith('jira-')) return 'jira-oauth' as const;
  return undefined;
}
