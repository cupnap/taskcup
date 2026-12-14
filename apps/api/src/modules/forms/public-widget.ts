import {readFileSync} from 'node:fs';
import {localeDirection, documentToHtml,formLinkSchema,formSurfaceText,markdownToDocument,type AppLocale,type collectorEnvironmentKeys} from '@taskcup/shared';
import type {z} from 'zod';
import {collectorFrameScript} from './collector-frame-script';

type Form=z.infer<typeof formLinkSchema>;
type Field=Form['fields'][number];
type EnvironmentKey=typeof collectorEnvironmentKeys[number];
type Copy=ReturnType<typeof formSurfaceText>;

function escape(value:string) {
  return value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
}

function control(field:Field,copy:Copy,language:AppLocale) {
  const id='field-'+field.id;
  const required=field.required?' required':'';
  const marker=field.required?' <span aria-hidden="true">*</span>':'';
  const formatHint=field.kind==='date'?copy.dateFormat:field.kind==='datetime'?copy.dateTimeFormat:
    field.kind==='time'?copy.timeFormat:field.kind==='labels'?copy.labelsFormat:'';
  const notes=[field.help&&id+'-help',formatHint&&id+'-format'].filter(Boolean);
  const description=notes.length ? ` aria-describedby="${notes.join(' ')}"` : '';
  const attributes=`id="${id}" name="${field.id}"${required}${description}`;
  const title=`<label for="${id}">${escape(field.label)}${marker}</label>`;
  const legend=`<legend>${escape(field.label)}${marker}</legend>`;
  const help=field.help?`<p class="help" id="${id}-help">${escape(field.help)}</p>`:'';
  const wrapper=`data-field="${field.id}" data-kind="${field.kind}"${field.condition?
    ` data-condition="${escape(JSON.stringify(field.condition))}" hidden`:''}`;
  if (field.kind==='section') {
    return `<section class="field" ${wrapper}><h2>${escape(field.label)}</h2>${help}
      ${documentToHtml(markdownToDocument(field.content??''),{language})}</section>`;
  }
  if (field.kind==='radio' || field.kind==='checkboxes') {
    const type=field.kind==='checkboxes'?'checkbox':'radio';
    const choices=field.options.map(option=>
      `<label class="choice"><input type="${type}" name="${field.id}" value="${escape(option.value)}"${type==='radio'?required:''}> ${escape(option.label)}</label>`).join('');
    return `<fieldset${description} ${wrapper}>${legend}${help}${choices}</fieldset>`;
  }
  if (field.kind==='table') {
    const columns=field.columns??[];
    const headers=columns.map(column=>`<th scope="col">${escape(column)}</th>`).join('');
    const cells=columns.map(column=>`<td><input type="text" maxlength="1000" aria-label="${escape(column)}"></td>`).join('');
    return `<fieldset${description} ${wrapper}>${legend}${help}
      <div class="table-scroll"><table><thead><tr>${headers}<td></td></tr></thead><tbody></tbody></table></div>
      <template><tr data-table-row>${cells}<td><button type="button" data-remove-row
        aria-label="${escape(copy.removeRow)}">×</button></td></tr></template>
      <button type="button" data-add-row>${escape(copy.addRow)}</button>
    </fieldset>`;
  }
  if (field.kind==='cascade') {
    const blank=`<option value="">${escape(copy.blank)}</option>`;
    const parents=field.options.filter(option=>!option.parent).map(option=>
      `<option value="${escape(option.value)}">${escape(option.label)}</option>`).join('');
    const children=field.options.flatMap(option=>option.parent?
      [`<option value="${escape(option.value)}" data-choice-parent="${escape(option.parent)}" hidden disabled>${escape(option.label)}</option>`]:[]).join('');
    return `<fieldset${description} ${wrapper}>${legend}${help}
      <label for="${id}">${escape(copy.primary)}</label>
      <select id="${id}"${required}>${blank}${parents}</select>
      <label for="${id}-child">${escape(copy.secondary)}</label>
      <select id="${id}-child" disabled>${blank}${children}</select>
    </fieldset>`;
  }
  const {min,max,minLength,maxLength}=field.validation??{};
  const lowerLength=minLength===undefined?'':` minlength="${minLength}"`;
  const upperLength=(limit:number)=>` maxlength="${Math.min(limit,maxLength??limit)}"`;
  let input:string;
  if (field.kind==='textarea') input=`<textarea ${attributes} rows="4"${lowerLength}${upperLength(20000)}></textarea>`;
  else if (['boolean','select','multiselect','user','multiuser'].includes(field.kind)) {
    const multiple=field.kind==='multiselect'||field.kind==='multiuser';
    const options=field.kind==='boolean'?[{value:'true',label:copy.yes},{value:'false',label:copy.no}]:field.options;
    const blank=multiple?'':`<option value="">${escape(copy.blank)}</option>`;
    input=`<select ${attributes}${multiple?' multiple':''}>${blank}${options.map(option=>`<option value="${escape(option.value)}">${escape(option.label)}</option>`).join('')}</select>`;
  } else if (field.kind==='attachment') {
    input=`<input ${attributes} type="file" multiple>`;
  } else {
    const type=['number','url','email'].includes(field.kind)?field.kind:'text';
    const extras=type==='number'
      ? ` step="any"${min===undefined?'':` min="${min}"`}${max===undefined?'':` max="${max}"`}`
      : lowerLength+upperLength(field.kind==='labels'?2000:255);
    input=`<input ${attributes} type="${type}"${extras}>`;
  }
  const hint=formatHint?`<p class="help" id="${id}-format">${escape(formatHint)}</p>`:'';
  return `<div class="field" ${wrapper}>${title}${help}${input}${hint}</div>`;
}

let workerSource:string|undefined;
export function collectorProofWorker() {
  workerSource ??= `const proof = (() => {
  const exports = {};
  ${readFileSync(require.resolve('@taskcup/shared/proof-of-work'),'utf8')}
  return exports;
})();
onmessage = ({data}) => {
  try { postMessage({nonce:proof.solveLoginProof(data.salt,data.difficulty)}); }
  catch { postMessage({error:true}); }
};
`;
  return workerSource;
}

export function renderCollector({
  form,buttonText,grant,parent,nonce,language,environment,
}:{form:Form;buttonText:string;grant:string;parent:string;nonce:string;language:AppLocale;environment:EnvironmentKey[]}) {
  const copy=formSurfaceText(language);
  return `<!doctype html>
<html lang="${language}"${localeDirection(language) === 'rtl'?' dir="rtl"':''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(form.name)}</title>
<style nonce="${nonce}">
:root { color-scheme: light dark; font: 14px/1.5 system-ui,sans-serif }
* { box-sizing: border-box }
body { margin:0; background:Canvas; color:CanvasText }
main { padding: clamp(1rem,4vw,1.5rem); min-width:0; max-width:38rem; margin:auto }
h1 { margin:0 0 .5rem; font-size:1.45rem; line-height:1.2; overflow-wrap:anywhere }
h2 { margin:0 0 .4rem; font-size:1.15rem; overflow-wrap:anywhere }
p { margin:0 0 .5rem; overflow-wrap:anywhere }
.intro { margin-bottom:1rem; white-space:pre-wrap }
.field,fieldset { margin:0 0 1rem }
label,legend { display:block; font-weight:600; overflow-wrap:anywhere }
fieldset { min-width:0; padding:.6rem .7rem; border:1px solid GrayText; border-radius:.38rem }
input,textarea,select,button { font:inherit; color:CanvasText; border:1px solid GrayText; border-radius:.38rem }
input:not([type=radio]):not([type=checkbox]),textarea,select { display:block; width:100%; background:Field; color:FieldText; padding:.46rem .62rem; margin-top:.24rem }
textarea { min-height:5rem; resize:vertical }
fieldset select + label { margin-top:.45rem }
input[type=radio],input[type=checkbox] { margin:0 }
.choice { display:flex; align-items:baseline; gap:.5rem; padding:.15rem 0; font-weight:400 }
.help { margin:.25rem 0; font-size:.93rem }
.environment { padding-left:1rem; margin:.35rem 0 0; overflow-wrap:anywhere }
.table-scroll { overflow:auto; margin-bottom:.4rem }
table { border-collapse:collapse; width:100% }
th,td { padding:.2rem .25rem; text-align:left }
td input { min-width:7rem }
button { padding:.48rem .9rem; max-width:100%; overflow-wrap:anywhere; cursor:pointer; background:ButtonFace; color:ButtonText }
button[type=submit] { border-color:Highlight; background:Highlight; color:HighlightText; font-weight:600 }
button:disabled { cursor:wait; opacity:.65 }
pre { white-space:pre-wrap; overflow-wrap:anywhere }
:focus-visible { outline:2px solid Highlight; outline-offset:3px }
[role=status]:not(:empty) { margin-top:1rem }
</style>
</head>
<body><main>
<h1>${escape(form.name)}</h1>
${form.description?`<p class="intro">${escape(form.description)}</p>`:''}
<form data-form-id="${form.id}" data-parent="${escape(parent)}" data-version="${form.version}"
data-collector-grant="${escape(grant)}" data-checking="${escape(copy.checking)}" data-submitted="${escape(copy.submitted)}"
data-invalid="${escape(copy.invalid)}" data-unavailable="${escape(copy.unavailable)}">
${form.fields.map(field=>control(field,copy,language)).join('\n')}
<div class="field"><label for="response-email">${escape(copy.email)} <span aria-hidden="true">*</span></label>
<input id="response-email" name="responseEmail" type="email" maxlength="254" autocomplete="email" required></div>
${environment.length?`<fieldset>
<label class="choice"><input name="environmentConsent" type="checkbox"> ${escape(copy.consent)}</label>
<ul class="environment">${environment.map(key=>`<li data-environment="${key}">${escape(copy[key])}</li>`).join('')}</ul>
</fieldset>`:''}
<button type="submit">${escape(buttonText)}</button>
</form>
<p role="status" tabindex="-1"></p>
</main><script nonce="${nonce}">${collectorFrameScript}</script></body></html>`;
}
