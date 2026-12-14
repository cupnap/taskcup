import {oauthBroker} from './broker.ts';

const {TASKCUP_ORIGIN:taskcup,OAUTH_BROKER_ORIGIN:origin,POWER_REDIRECT_URI:powerRedirect,
  CLIENT_ID:clientId,CLIENT_SECRET:clientSecret,OAUTH_BROKER_KEY:key}=process.env;
if (!taskcup || !origin || !powerRedirect || !clientId || !clientSecret || !key || !/^[a-f0-9]{64}$/i.test(key))
  throw Error('Missing Power Platform OAuth relay configuration');
const port=Number(process.env.PORT??8080);
if (!Number.isInteger(port) || port<1 || port>65535) throw Error('Invalid relay port');
oauthBroker({taskcup,origin,powerRedirect,clientId,clientSecret,key:Buffer.from(key,'hex')}).listen(port,'0.0.0.0');
