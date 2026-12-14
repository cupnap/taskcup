const request = (type, payload = {}) => parent.postMessage({id: type, type, ...payload}, '*');
const sections = [...document.querySelectorAll('[data-language]')];
const sectionByLanguage = new Map(sections.map(section => [section.lang, section]));
const showContext = (context) => {
  const active = sectionByLanguage.get(context?.locale ?? context?.language) ?? sectionByLanguage.get('en');
  document.documentElement.lang = active.lang;
  document.documentElement.dir = active.dir || 'ltr';
  document.documentElement.dataset.theme = context?.theme === 'dark' ? 'dark' : 'light';
  document.title = active.querySelector('h1').textContent;
  for (const section of sections) section.hidden = section !== active;
};
addEventListener('message', (event) => {
  if (event.source !== parent || !event.data) return;
  if (event.data.type === 'contextChanged' || (event.data.type === 'response' && event.data.id === 'context' && event.data.ok)) {
    showContext(event.data.data);
  }
});
for (const button of document.querySelectorAll('button')) {
  button.addEventListener('click', () => request('navigate', {path: '/admin/oauth?section=apps'}));
}
new ResizeObserver(() => request('resize', {height: Math.max(48, Math.min(1600, document.querySelector('main').offsetHeight))}))
  .observe(document.querySelector('main'));
request('context');
