const key = document.querySelector('#key');
const title = document.querySelector('#title');
let language = 'ru';
let issueKey;
let requestId;
let unavailable = false;
let previousHeight;

function showUnavailable() {
  title.textContent = language === 'en' ? 'Issue unavailable' : 'Задача недоступна';
}

function applyContext(context) {
  if (typeof context?.issueKey !== 'string') return;
  language = context.language === 'en' ? 'en' : 'ru';
  document.documentElement.lang = language;
  document.title = language === 'en' ? 'Issue summary' : 'Сводка задачи';
  document.documentElement.dataset.theme = context.theme === 'dark' ? 'dark' : 'light';
  if (context.issueKey === issueKey) {
    if (unavailable) showUnavailable();
    return;
  }
  issueKey = context.issueKey;
  key.textContent = issueKey;
  title.textContent = '';
  unavailable = false;
  requestId = 'issue-' + issueKey;
  window.parent.postMessage({type:'request', id:requestId, path:'/issues/'+encodeURIComponent(issueKey), method:'GET'}, '*');
}

window.addEventListener('message', event => {
  if (event.source !== window.parent || !event.data) return;
  const {type, id, ok, data} = event.data;
  if (type === 'contextChanged' || (type === 'response' && id === 'ctx' && ok)) {
    applyContext(data);
  } else if (type === 'response' && requestId && id === requestId) {
    unavailable = !ok || typeof data?.title !== 'string';
    if (unavailable) showUnavailable();
    else title.textContent = data.title;
  }
});
window.parent.postMessage({type:'context', id:'ctx'}, '*');
new ResizeObserver(() => {
  const height = Math.min(1600, Math.max(48, Math.ceil(document.body.getBoundingClientRect().height)));
  if (height !== previousHeight) {
    previousHeight = height;
    window.parent.postMessage({type:'resize', id:'height', height}, '*');
  }
}).observe(document.body);
