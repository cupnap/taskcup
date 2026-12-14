// The first visit to the main page opens the language of the browser; an explicit choice wins afterwards.
(() => {
  let chosen;
  try { chosen = localStorage.getItem('language'); } catch { return; }
  if (chosen || location.hash || document.referrer.startsWith(location.origin)) return;
  const available = document.currentScript.dataset.languages.split(' ');
  const aliases = {pt: 'pt-BR', zh: 'zh-CN', in: 'id', prs: 'fa'};
  for (const wanted of navigator.languages ?? [navigator.language]) {
    const code = wanted.toLowerCase();
    const parts = code.split('-');
    const match = [code, parts.slice(0, 2).join('-'), parts[0]].flatMap(part => [part, aliases[part]?.toLowerCase()])
      .map(part => available.find(language => language.toLowerCase() === part)).find(Boolean);
    if (!match) continue;
    if (match !== 'en') location.replace(match.toLowerCase() + '/');
    return;
  }
})();
