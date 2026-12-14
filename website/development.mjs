import {escape, fill, languages, layout, numbers} from './layout.mjs';

export function developmentPage(language, t, facts) {
  const {dev} = t;
  const locale = language === 'fa' ? 'fa-u-ca-gregory-nu-latn' : language;
  const date = value => new Intl.DateTimeFormat(locale, {dateStyle: 'long', timeZone: 'UTC'}).format(new Date(value)).replace(/ г\.$/, '');
  const count = numbers(language);
  const compact = numbers(language, {notation: 'compact', maximumSignificantDigits: 3});
  const percent = numbers(language, {style: 'percent', maximumFractionDigits: 1, minimumFractionDigits: 1});
  const name = new Intl.DisplayNames([locale], {type: 'language'});
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
  const {code, ranking, models, tests} = facts;
  const read = sum(models, 'read');
  const minutes = sum(tests, 'minutes');
  const values = {
    ranked: date(ranking.date), tie: percent.format(0.009), start: date(code.start), end: date(code.end),
    cached: numbers(language, {style: 'percent'}).format(sum(models, 'cached') / read),
    runs: count.format(sum(models, 'runs')), issues: count.format(200_000),
    time: [['hour', Math.floor(minutes / 60)], ['minute', minutes % 60]]
      .map(([unit, value]) => numbers(language, {style: 'unit', unit}).format(value)).join(' '),
  };
  const say = text => fill(text, values);
  const table = (columns, rows) => `  <div class="scroll" role="region" aria-label="${escape(columns[0])}" tabindex="0"><table class="facts">
    <thead><tr>${columns.map(column => `<th scope="col">${column}</th>`).join('')}</tr></thead>
    <tbody>
${rows.map(([first, ...cells]) => `      <tr><th scope="row">${first}</th>${cells.map((cell, index) =>
    `<td data-name="${escape(columns[index + 1])}">${cell}</td>`).join('')}</tr>`).join('\n')}
    </tbody>
  </table></div>`;
  const total = (value, label) => `    <div><dt>${label}</dt><dd>${value}</dd></div>`;

  const hero = `  <div class="pitch">
    <h1>${dev.h1}</h1>
    <p>${dev.lead}</p>
  </div>`;
  const main = `<section class="band who">
  <h2>${dev.whoH}</h2>
  <div class="text">${dev.whoP.map(text => `<p>${text}</p>`).join('')}</div>
</section>
<section class="band languages-used">
  <h2>${dev.langH}</h2>
  <div class="text">${dev.langP.map(text => `<p>${say(text)}</p>`).join('')}</div>
  <ol class="rank">
${Object.keys(languages).map((code, index) => `    <li><span>${index + 1}</span><b>${escape(name.of(code.split('-')[0]))}</b>` +
    `<span>${percent.format(ranking.shares[code] / 100)}</span></li>`).join('\n')}
  </ol>
  <p class="src">${say(dev.langNote)}</p>
</section>
<section class="band ai">
  <h2>${dev.aiH}</h2>
  <div class="text">${dev.aiP.map(text => `<p>${say(text)}</p>`).join('')}</div>
${table(dev.aiCols, [...models, {model: dev.aiTotal, ...Object.fromEntries(['runs', 'requests', 'written', 'read'].map(key => [key, sum(models, key)]))}]
    .map(({model, runs, requests, written, read}) => [model, count.format(runs), count.format(requests), compact.format(written), compact.format(read)]))}
  <p class="src">${say(dev.aiNote)}</p>
</section>
<section class="band tests">
  <h2>${dev.testH}</h2>
  <dl class="totals">
${[sum(tests, 'count'), code.testLines, code.lines].map((value, index) => total(count.format(value), dev.totals[index])).join('\n')}
  </dl>
  <div class="text">${dev.testP.map(text => `<p>${say(text)}</p>`).join('')}</div>
${table(dev.testCols, tests.map(({kind, count: amount}) => [dev.kinds[kind][0], count.format(amount), dev.kinds[kind][1]]))}
  <p class="src">${say(dev.testNote)}</p>
</section>`;
  return layout({language, t, section: 'development/', title: dev.title, desc: dev.desc, hero, main,
    nav: [['../#inside', t.nav[0]], ['../#compare', t.nav[1]], ['../#install', t.nav[2]], ['../#faq', t.nav[3]]]});
}
