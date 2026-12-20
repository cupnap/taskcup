// A parameter is named by its last word, however the words are joined: `login_token`, `X-Amz-Signature`, `apiKey`, `user[password]`.
// `minTokenCount` counts and `passwordPolicy` describes: they hold no secret.
const endings=/(?:token|secret|password|passwd|signature|credentials?|(?:access|api|app|auth|encryption|private|secret|signing|subscription)key|(?:access|accesskey|session|sess)id)$/u;
const lastWords=new Set(['sig','pwd','jwt','otp','secrets','tokens','passwords']);
const names=new Set(['auth','authorization','bearer','basicauth','httpauth','proxyauth','secretid','oauthverifier','totp','pass','passcode','passphrase','pw','sid','authcode','assertion',
  'samlresponse','tempauth','zak','sas']);
const signedStorage=/^x-(?:amz|goog)-/iu;
// These name a plain value as often as a secret one, so the value decides: an issue key or a short code stays.
const unclear=new Set(['key','code','ticket','session','sign','hmac','hm','st']);
const keyLike=/^(?=[^\d]*\d)(?=[^a-z]*[a-z])[\w.~+/=:-]{16,}$/iu,issueKey=/^[a-z][a-z0-9_]*-\d+$/iu;
// Google Drive and Dropbox links do not open without these, and they open nothing but the shared document.
const shared=new Set(['resourcekey','rlkey']);
// The word of a secret with something after it, as in `token_hash` or `secretSanta`, is judged by the value as well.
const mentions=/token|secret|passw|signature|credential|(?:access|session|sess)id|(?:access|api|encryption|private|signing|subscription)key/u;
const mentioned=new Set(['auth','authorization','jwt','otp','pwd','sid','sig']);

export function secretParameter(name:string,value:()=>string) {
  if (signedStorage.test(name)) return true;
  const words=name.replace(/([a-z\d])([A-Z])/gu,'$1 $2').toLowerCase().split(/[^a-z\d]+/u).map(word=>word.replace(/\d+$/u,'')).filter(Boolean);
  if (words.length>1 && words.at(-1)==='value') words.pop();
  const last=words.at(-1),whole=words.join('');
  if (!last || shared.has(whole)) return false;
  if (names.has(whole) || lastWords.has(last) || endings.test(whole)) return true;
  if (!unclear.has(last) && !mentions.test(whole) && !words.some(word=>mentioned.has(word))) return false;
  const text=value();
  return keyLike.test(text) && !issueKey.test(text);
}
