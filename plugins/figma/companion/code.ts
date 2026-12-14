import {designFromUrl} from '../src/design.ts';

type Layer={id:string;addDevResourceAsync?:(url:string,name:string)=>Promise<void>};
declare const figma:{
  editorType:string;
  currentPage:{selection:Layer[]};
  showUI:(html:string,settings:{width:number;height:number;themeColors:boolean})=>void;
  ui:{onmessage:(value:unknown)=>void;postMessage:(value:object)=>void};
  openExternal:(url:string)=>void;
};
declare const __html__:string;
declare const taskcupOrigin:string;

figma.showUI(__html__,{width:340,height:300,themeColors:true});
figma.ui.postMessage({canAddBacklink:figma.editorType==='figma' && figma.currentPage.selection.length===1});
figma.ui.onmessage=async raw=>{
  const message=raw as {type:string;url:string;key:string;backlink?:boolean}|null;
  if (message?.type!=='link') return;
  const design=designFromUrl(message.url);
  const key=typeof message.key==='string'?message.key.toUpperCase():'';
  if (!design || !/^[A-Z][A-Z0-9_]{1,254}-[1-9][0-9]{0,9}$/.test(key) || Number(key.split('-')[1])>2147483647) {
    figma.ui.postMessage({result:'invalid'});return;
  }
  const issue=new URL('/browse/'+key,taskcupOrigin);
  const layer=figma.currentPage.selection[0];
  if (message.backlink===true) {
    if (figma.editorType!=='figma' || figma.currentPage.selection.length!==1 || !layer?.addDevResourceAsync) {
      figma.ui.postMessage({result:'unavailable'});return;
    }
    try {await layer.addDevResourceAsync(issue.href,'Taskcup '+key);}
    catch {figma.ui.postMessage({result:'unavailable'});return;}
  }
  issue.searchParams.set('plugin-figma',design.url);
  figma.openExternal(issue.href);
  figma.ui.postMessage({result:'opened'});
};
