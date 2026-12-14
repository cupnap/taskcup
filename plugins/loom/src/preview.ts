import {localeDirection} from '../../../packages/shared/src/modules/localization/locale-tags.ts';
import {loomCopy} from './copy.ts';
import {canonicalRecording} from './recording-url.ts';

const root=document.querySelector<HTMLDivElement>('#preview')!;
const player=document.createElement('iframe');
const source=document.createElement('a');
const message=document.createElement('p');
source.target='_blank';
source.rel='noopener noreferrer';
player.allow='fullscreen';
player.referrerPolicy='no-referrer';
const id='loom-preview';
window.addEventListener('message',event=>{
  if (event.source!==parent || !(event.data?.type==='contextChanged'||(event.data?.type==='response'&&event.data.id===id&&event.data.ok))) return;
  const {language,theme,launch}=event.data.data;
  const text=loomCopy(language);
  document.documentElement.lang=text.language;
  document.documentElement.dir=localeDirection(text.language);
  document.documentElement.dataset.theme=theme;
  const url=canonicalRecording(launch);
  if (!url) {
    message.textContent=text.invalidLink;
    root.replaceChildren(message);
    return;
  }
  source.textContent=text.openLink;
  source.href=url;
  player.title=text.playerTitle;
  const embed=url.replace('/share/','/embed/');
  if (player.src!==embed) player.src=embed;
  if (!root.contains(player)) root.replaceChildren(player,source);
});
new ResizeObserver(()=>parent.postMessage({id:'loom-resize',type:'resize',
  height:Math.min(900,Math.max(64,document.body.scrollHeight+24))},'*')).observe(document.body);
parent.postMessage({type:'context',id},'*');
