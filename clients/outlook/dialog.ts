import {localeDirection} from '../../packages/shared/src/modules/localization/locale-tags.ts';
import {authorize} from '../shared/oauth.ts';
import {language,messages} from '../shared/messages.ts';

const parameters=new URLSearchParams(location.search);
const start=parameters.get('start');
const state=parameters.get('state')??'';
const challenge=parameters.get('challenge')??'';
const redirectUri=location.origin+location.pathname;
history.replaceState(null,'',location.pathname);

if (start==='1' && /^[A-Za-z\d_-]{43}$/.test(state) && /^[A-Za-z\d_-]{43}$/.test(challenge)) {
  location.replace(authorize({origin:TASKCUP_OUTLOOK_ORIGIN,clientId:TASKCUP_OUTLOOK_CLIENT_ID,redirectUri,refresh:false},state,challenge));
} else {
  Office.onReady(()=>{
    const locale=language(Office.context.displayLanguage);
    const text=messages[locale];
    document.documentElement.lang=locale;
    document.documentElement.dir=localeDirection(locale);
    document.querySelector('#result')!.textContent=text.redirection;
    Office.context.ui.messageParent(JSON.stringify({
      code:parameters.get('code'),iss:parameters.get('iss'),error:parameters.get('error'),state,
    }),{targetOrigin:location.origin});
  });
}
