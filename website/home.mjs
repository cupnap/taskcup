import {existsSync, readFileSync} from 'node:fs';
import {blob, demo, escape, fill, folder, languages, layout, mark, numbers, repo, site} from './layout.mjs';

const {version} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const sizes = {board: [2520, 1575], search: [2240, 1400], workflow: [2520, 1575], backlog: [2240, 1400]};
const sources = {
  ClickUp: ['https://clickup.com/pricing', 'https://clickup.com/import'],
  Jira: ['https://support.atlassian.com/jira-cloud-administration/docs/explore-jira-cloud-plans/',
    'https://support.atlassian.com/jira-cloud-administration/docs/migrate-from-other-issue-trackers/'],
  Linear: ['https://linear.app/pricing', 'https://linear.app/docs/import-issues'],
  OpenProject: ['https://www.openproject.org/pricing/', 'https://www.openproject.org/jira-migrator/',
    'https://www.openproject.org/docs/mobile-app-guide/'],
  Plane: ['https://plane.so/pricing', 'https://docs.plane.so/importers/overview'],
  Redmine: ['https://www.redmine.org/projects/redmine/wiki/Features',
    'https://www.redmine.org/projects/redmine/wiki/ThirdPartyTools'],
  YouTrack: ['https://www.jetbrains.com/help/youtrack/server/manage-youtrack-server-license.html',
    'https://www.jetbrains.com/help/youtrack/server/imports.html'],
};

// People working at the same time, stored issues, CPU threads, gigabytes of memory and of disk space.
const servers = [
  {people: 1, issues: 0, threads: 2, memory: 4, disk: 10},
  {people: 50, issues: 20_000, threads: 2, memory: 4, disk: 20},
  {people: 100, issues: 100_000, threads: 4, memory: 8, disk: 40},
];

const commands = [
  `curl -fLO ${repo}/releases/latest/download/taskcup-local.yaml`,
  'docker compose -f taskcup-local.yaml up -d',
  'docker compose -f taskcup-local.yaml exec api setup-link',
];

const noWrap = text => text.replace(/(A?GPL-\d\.\d)/g, '<span class="nb">$1</span>');

export function homePage(language, t) {
  const up = language === 'en' ? '' : '../';
  const own = name => name === 'Taskcup' ? ' class="own"' : '';
  const badge = name => name === 'Taskcup' ? `<span class="badge">${mark}</span>` : '';
  const image = (name, theme = '') => {
    const file = `images/${folder(language)}${name}${theme}.webp`;
    return up + (existsSync(new URL(`../docs/${file}`, import.meta.url)) ? file : `images/${name}${theme}.webp`);
  };
  const shot = (name, alt, first) => `<a class="shot" href="${image(name)}" aria-label="${escape(`${alt}. ${t.zoom}`)}">` +
    `<picture><source srcset="${image(name, '-dark')}" media="(prefers-color-scheme: dark)"><img src="${image(name)}" width="${sizes[name][0]}" height="${sizes[name][1]}" alt="${escape(alt)}"${first ? '' : ' loading="lazy"'}></picture></a>`;
  const list = (rows, name) => `<dl${name ? ` class="${name}"` : ''}>\n` +
    rows.map(([term, text]) => `    <div${own(term)}><dt>${badge(term)}${term}</dt><dd>${text}</dd></div>`).join('\n') + '\n  </dl>';
  const anchors = ['#inside', '#compare', '#install', '#faq'];
  const address = site + folder(language);
  const app = {
    '@context': 'https://schema.org', '@type': 'SoftwareApplication', name: 'Taskcup', applicationCategory: 'BusinessApplication',
    operatingSystem: 'Linux, macOS, Windows (Docker)', softwareVersion: version, description: t.desc, url: address, inLanguage: language,
    license: 'https://www.gnu.org/licenses/agpl-3.0.html', offers: {'@type': 'Offer', price: '0', priceCurrency: 'USD'},
  };
  const gigabytes = numbers(language, {style: 'unit', unit: 'gigabyte'});
  const count = numbers(language);
  const [, small, large] = servers;
  const loads = {small: small.people, large: large.people, smallIssues: count.format(small.issues), largeIssues: count.format(large.issues)};
  const requirements = servers.map(({threads, memory, disk}, index) => {
    const name = fill(t.reqRows[index], loads);
    return `      <tr><th scope="row">${name}</th>${[threads, gigabytes.format(memory), gigabytes.format(disk)].map((value, column) =>
      `<td data-name="${escape(t.reqCols[column])}">${value}</td>`).join('')}</tr>`;
  }).join('\n');
  const head = (language === 'en' ? `<script src="language.js" data-languages="${Object.keys(languages).join(' ')}"></script>\n` : '') +
    `<script type="application/ld+json">${JSON.stringify(app).replace(/</g, '\\u003c')}</script>\n`;
  const hero = `  <div class="pitch">
    <h1>${t.h1}</h1>
    <div>
      <p>${t.lead}</p>
      <div class="go"><a class="btn main" href="#install">${t.cta}</a><a class="btn alt" href="${demo}">${t.ctaDemo}</a></div>
    </div>
  </div>
  ${shot('board', t.boardAria, true)}`;
  const main = `<section class="band ask">
  <h2>${t.askH}</h2>
  <p>${t.askP}</p>
  <p class="tql" lang="en" dir="ltr">project <b>=</b> MOB <b>AND</b> status <b>!=</b> <u>"Done"</u> <b>ORDER BY</b> due</p>
  ${shot('search', t.searchAlt)}
</section>
<section class="band one">
  <div><h2>${t.oneH}</h2><p class="pledge">${t.pledge}</p></div>
  ${list(t.one)}
</section>
<section class="band all" id="inside">
  <h2>${t.allH}</h2>
  ${list(t.all, 'list')}
</section>
<section class="band pair">
${Object.entries(t.pair).map(([name, [heading, text, alt]]) => `  <article>
    <div><h2>${heading}</h2><p>${text}</p></div>
    ${shot(name, alt)}
  </article>`).join('\n')}
</section>
<section class="band cmp" id="compare">
  <h2>${t.cmpH}</h2>
  <p>${t.cmpIntro}</p>
  <div class="scroll" role="region" aria-label="${escape(t.cmpAria)}" tabindex="0"><table>
    <thead><tr><td></td>${t.cmpCols.map(name => `<th scope="col">${name}</th>`).join('')}</tr></thead>
    <tbody>
${Object.entries(t.cmpRows).map(([name, cells]) =>
    `      <tr${own(name)}><th scope="row">${badge(name)}${name}</th>${cells.map(cell => `<td>${noWrap(cell)}</td>`).join('')}</tr>`).join('\n')}
    </tbody>
  </table></div>
  <p class="src">${t.cmpNote}</p>
  <p class="src">${t.cmpSrc}: ${Object.entries(sources).map(([name, pages]) => pages.map((href, index) =>
    index ? ` <a href="${href}" aria-label="${name}, ${index + 1}">[${index + 1}]</a>` : `<a href="${href}">${name}</a>`).join('')).join(', ')}</p>
  <h3>${t.cmpFitHeading}</h3>
  ${list(Object.entries(t.cmpFit), 'list')}
</section>
<section class="band install" id="install">
  <h2>${t.instH}</h2>
  <div class="cols">
    <div class="cmd"><pre lang="en" dir="ltr">${commands.map(line => `<code>${line}</code>`).join('\n')}</pre><button type="button" data-done="${escape(t.copied)}">${t.copy}</button></div>
    <ol>${t.steps.map(step => `<li>${step}</li>`).join('')}</ol>
  </div>
  <p class="note">${t.prod}</p>
  <h3>${t.reqH}</h3>
  <table class="req">
    <thead><tr><td></td>${t.reqCols.map(name => `<th scope="col">${name}</th>`).join('')}</tr></thead>
    <tbody>
${requirements}
    </tbody>
  </table>
  <p class="note">${t.reqNote}</p>
</section>
<section class="band word">
  <strong lang="la">taskcup</strong>
  <p>${t.wordP}</p>
</section>
<section class="band know">
  <h2>${t.knowH}</h2>
  <div class="cols">
${t.know.map(([heading, text]) => `    <div><h3>${heading}</h3><p>${text}</p></div>`).join('\n')}
  </div>
</section>
<section class="band next">
  <h2>${t.nextH}</h2>
  ${list(t.next, 'list')}
  <p>${t.nextP} <a href="${repo}/issues">${t.nextLink}</a></p>
</section>
<section class="band faq" id="faq">
  <h2>${t.faqH}</h2>
${t.faq.map(([question, answer]) => `  <details><summary>${question}</summary><p>${answer}</p></details>`).join('\n')}
</section>`;
  return layout({language, t, title: t.title, desc: t.desc, head, hero, main, nav: anchors.map((href, index) => [href, t.nav[index]])});
}
