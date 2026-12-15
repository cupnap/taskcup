export const site = 'https://cupnap.github.io/taskcup/';
export const repo = 'https://github.com/cupnap/taskcup';
export const demo = 'https://demo.cupnap.com/';
const email = 'hello@cupnap.com';
export const blob = repo + '/blob/main/';

// The order follows website/development.json: the share of websites in each language.
export const languages = {
  en: 'English', es: 'Español', de: 'Deutsch', ja: '日本語', fr: 'Français', 'pt-BR': 'Português (Brasil)', ru: 'Русский',
  it: 'Italiano', nl: 'Nederlands', pl: 'Polski', tr: 'Türkçe', id: 'Bahasa Indonesia', 'zh-CN': '简体中文', fa: 'فارسی', cs: 'Čeština',
};
export const folder = language => language === 'en' ? '' : language.toLowerCase() + '/';
// Persian pages use the same digits as commands, versions and the product itself.
export const numbers = (language, options) => new Intl.NumberFormat(language === 'fa' ? 'fa-u-nu-latn' : language, options);

export const shapes = '<path d="M41 25.5h3.5a6.8 6.8 0 0 1 0 13.6h-3.5" fill="none" stroke="#d3f36b" stroke-width="5"/>' +
  '<path d="M12 21a2 2 0 0 1 2-2h26a2 2 0 0 1 2 2v17a10 10 0 0 1-10 10h-10a10 10 0 0 1-10-10z" fill="#fff"/>' +
  '<path d="M20.5 33.5l5 5 9.5-10.5" fill="none" stroke="#0f3d31" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>';
export const mark = `<svg aria-hidden="true" viewBox="11 17 44 33"><mask id="brandmark-cutout"><rect width="64" height="64" fill="white"/><path class="brandmark-check" d="M20.5 33.5l5 5 9.5-10.5" fill="none" stroke="black" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></mask><path class="brandmark-handle" d="M41 25.5h3.5a6.8 6.8 0 0 1 0 13.6h-3.5" fill="none" stroke-width="5"/><path d="M12 21a2 2 0 0 1 2-2h26a2 2 0 0 1 2 2v17a10 10 0 0 1-10 10h-10a10 10 0 0 1-10-10z" fill="currentColor" mask="url(#brandmark-cutout)"/></svg>`;
const globe = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"/></svg>';

const halfMoon = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/></svg>';

export const escape = text => text.replace(/&(?!nbsp;)/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const fill = (text, values) => text.replace(/\{(\w+)\}/g, (token, name) => values[name] ?? unknown(token));
const unknown = token => { throw Error(`Unknown token ${token}`); };

export function layout({language, t, section = '', title, desc, hero, main, head = '', nav}) {
  const own = folder(language) + section;
  const up = '../'.repeat(own.split('/').length - 1);
  const home = section ? '../' : './';
  const address = site + own;
  const links = Object.entries(languages).map(([code, name]) =>
    `<li><a href="${up}${folder(code) + section || './'}" lang="${code}" hreflang="${code}"${code === language ? ' aria-current="true"' : ''}>${name}</a></li>`).join('');
  const footer = [[repo, t.foot[0]], [blob + (language === 'ru' ? 'README.ru.md' : 'README.md'), t.foot[1]],
    [section ? './' : 'development/', t.dev.link], [blob + 'LICENSE', t.foot[2]], [blob + 'SECURITY.md', t.foot[3]],
    [`mailto:${email}`, `<bdi>${email}</bdi>`]];
  return `<!doctype html>
<html lang="${language}"${language === 'fa' ? ' dir="rtl"' : ''}>
<head>
<meta charset="utf-8">
<title>${escape(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="${escape(desc)}">
<meta name="theme-color" content="#0f3d31">
<link rel="canonical" href="${address}">
${Object.keys(languages).map(code => `<link rel="alternate" hreflang="${code}" href="${site}${folder(code)}${section}">`).join('\n')}
<link rel="alternate" hreflang="x-default" href="${site}${section}">
<meta property="og:type" content="website">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(desc)}">
<meta property="og:url" content="${address}">
<meta property="og:image" content="${site}images/preview.png">
<link rel="icon" href="${up}icon.svg" type="image/svg+xml">
<link rel="preload" href="${up}fonts/GolosText-400_700-${language === 'ru' ? 'cyrillic' : 'latin'}.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${up}site.css">
<script src="${up}theme.js"></script>
${head}</head>
<body>
<a class="skip" href="#main">${t.skip}</a>
<header class="band hero">
  <div class="top">
    <a class="logo" href="${home}">${mark}Taskcup</a>
    <nav>${nav.map(([href, name]) => `<a href="${href}">${name}</a>`).join('')}<a href="${repo}">GitHub</a></nav>
    <div class="tools">
    <button class="theme" type="button" aria-label="${escape(t.theme)}" title="${escape(t.theme)}" aria-pressed="false" hidden>${halfMoon}</button>
    <details class="languages"><summary aria-label="${escape(`${t.language}: ${languages[language]}`)}" data-code="${language.split('-')[0].toUpperCase()}">${globe}<span>${languages[language]}</span></summary><ul>${links}</ul></details>
    </div>
  </div>
${hero}
</header>
<main id="main">
${main}
</main>
<footer class="band">
  ${footer.map(([href, name]) => `<a href="${href}">${name}</a>`).join(' ')}
  <p>${t.legal}</p>
</footer>
<script src="${up}site.js" defer></script>
</body>
</html>
`;
}
