import {formReturn} from '../forms/login-return';

const consentKey='taskcup.oauth.resume';
const issueKey='taskcup.issue.resume';
const lifetime=10*60_000;
function issueLink(path:string) {
  if (path.length>8192 || !/^\/browse\/[A-Za-z][A-Za-z0-9_]{1,254}-[1-9][0-9]{0,9}\?/.test(path) || /[\\\r\n]/u.test(path)) return false;
  const query=new URL(path,'https://taskcup.invalid').searchParams;
  return [...query.keys()].some(key=>/^plugin-[a-z][a-z0-9.-]{0,79}$/.test(key));
}
function savedIssueLink() {
  try {
    const raw=sessionStorage.getItem(issueKey);
    if (!raw) return;
    const saved=JSON.parse(raw);
    if (typeof saved.path==='string' && typeof saved.expires==='number' && saved.expires>Date.now() && issueLink(saved.path))
      return saved.path as string;
    sessionStorage.removeItem(issueKey);
  } catch { /* Browser storage can be disabled. */ }
}
export function rememberIssueLink(path:string) {
  if (!issueLink(path)) return;
  try {sessionStorage.setItem(issueKey,JSON.stringify({path,expires:Date.now()+lifetime}));}
  catch { /* Browser storage can be disabled. */ }
}
export function clearIssueLink(path:string) {
  if (savedIssueLink()!==path) return;
  try {sessionStorage.removeItem(issueKey);} catch { /* Browser storage can be disabled. */ }
}
// Keep the request in this tab across password, passkey and external single sign-on.
export function rememberConsent(search:string) {
  if (search.length>16384) return;
  try {sessionStorage.setItem(consentKey,JSON.stringify({search,expires:Date.now()+lifetime}));}
  catch { /* Browser storage is unavailable in some private contexts. */ }
}
export function clearConsent() {
  try {sessionStorage.removeItem(consentKey);} catch { /* Storage may be disabled. */ }
}
export function afterLogin() {
  try {
    const raw=sessionStorage.getItem(consentKey);
    if(raw) {
      const saved=JSON.parse(raw);
      if(typeof saved.search==='string'&&saved.search.startsWith('?')&&saved.search.length<=16384&&saved.expires>Date.now())
        return '/oauth/consent'+saved.search;
      clearConsent();
    }
  } catch { /* An unavailable or expired continuation uses the workspace home. */ }
  return savedIssueLink() ?? formReturn() ?? '/projects';
}
