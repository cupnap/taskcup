import {scopes} from '../../connector-tools/contract.ts';

export class TaskcupOAuth2Api {
  name='taskcupOAuth2Api';
  displayName='Taskcup OAuth2 API';
  extends=['oAuth2Api'];
  properties=[
    {displayName:'Taskcup HTTPS Origin',name:'origin',type:'string',default:'',placeholder:'https://taskcup.example.org',required:true},
    {displayName:'Grant Type',name:'grantType',type:'hidden',default:'pkce'},
    {displayName:'Authorization URL',name:'authUrl',type:'hidden',default:"={{ $self.origin.replace(/\\/$/, '') + '/api/oauth/authorize' }}"},
    {displayName:'Access Token URL',name:'accessTokenUrl',type:'hidden',default:"={{ $self.origin.replace(/\\/$/, '') + '/api/oauth/token' }}"},
    {displayName:'Scope',name:'scope',type:'hidden',default:scopes.join(' ')},
    {displayName:'Authentication',name:'authentication',type:'hidden',default:'body'},
    {displayName:'Auth URI Query Parameters',name:'authQueryParameters',type:'hidden',default:''},
  ];
}
