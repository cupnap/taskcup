// Boards have no key. The board number keeps generated project keys distinct between boards with similar names.
export function mondayBoardKey(name:string,id:string) {
  const words=name.normalize('NFKD').replace(/\p{M}/gu,'').toUpperCase().split(/[^A-Z0-9]+/u).filter(word=>/^[A-Z]/u.test(word));
  const letters=(words.length>1?words.map(word=>word[0]).join(''):words[0]??'').slice(0,5);
  return (letters||'MON')+id.slice(-4);
}

// Items have no number. The board key and item number identify the item; Taskcup numbers items in creation order.
export function mondayItemKey(projectKey:string,id:string) {
  return projectKey+'-'+id;
}
