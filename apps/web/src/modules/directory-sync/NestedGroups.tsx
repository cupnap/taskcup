import {useRef,useState} from 'react';
import type {DirectoryEntry} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Loading,Notice} from '../../ui/components';
import {usePages,useResource,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {PickEntry} from '../permissions/controls';

type Group = DirectoryEntry & {managed:boolean};
const groupDirectory = '/permissions/directory/groups';

export function NestedGroups() {
  const {t} = useText();
  const [parent,setParent] = useState<DirectoryEntry>();
  return <section aria-labelledby="directory-sync-group-title" className="panel directory-sync-panel">
    <div className="directory-sync-section">
      <h2 id="directory-sync-group-title">{t('directory-sync.nesting')}</h2>
      <p className="muted">{t('directory-sync.nestingHelp')}</p>
    </div>
    <PickEntry path={groupDirectory} label={t('directory-sync.pickParent')} value={parent?.id ?? ''} initial={parent}
      onChange={entry=>setParent(entry.id?entry:undefined)} />
    {parent?<Children key={parent.id} parent={parent} />:<p className="muted">{t('directory-sync.noParent')}</p>}
  </section>;
}

function Children({parent}:{parent:DirectoryEntry}) {
  const {t} = useText();
  const [child,setChild] = useState<DirectoryEntry>();
  const [version,refresh] = useState(0);
  const task = useTask();
  const heading = useRef<HTMLHeadingElement>(null);
  const base = '/directory-sync/groups/'+parent.id;
  const parentInfo = useResource<Group>(base);
  const path = base+'/children';
  const children = usePages<Group>(path,version);
  const editable = parentInfo.data?.managed===false;
  function update(entry:DirectoryEntry,add:boolean) {
    void task.run(async()=>{
      await command(path+'/'+entry.id,add?'PUT':'DELETE');
      setChild(undefined);
      heading.current?.focus();
      refresh(current=>current+1);
    },add?'directory-sync.childAdded':'directory-sync.childRemoved');
  }
  return <div className="directory-sync-children">
    <div className="directory-sync-heading">
      <h3 ref={heading} tabIndex={-1}>{t('directory-sync.childrenFor',{name:parent.name})}</h3>
      {parentInfo.data?.managed && <Badge text={t('directory-sync.managed')} />}
    </div>
    {parentInfo.data?.managed && <p className="muted">{t('directory-sync.readOnly')}</p>}
    {!!(parentInfo.error ?? children.error) && <Notice error={parentInfo.error ?? children.error} />}
    <Notice {...task} />
    {!children.loaded && !children.error && <Loading />}
    {children.loaded && !children.items.length && <EmptyState icon="nodes" title={t('directory-sync.noChildren')}
      hint={t(editable?'directory-sync.noChildrenHelp':'directory-sync.readOnly')} />}
    {children.items.length>0 && <ul className="directory-sync-records">
      {children.items.map(group=><li key={group.id} className="directory-sync-row">
        <div className="directory-sync-identity"><Icon name="users" /><strong>{group.name}</strong>
          {group.managed && <Badge text={t('directory-sync.managed')} />}</div>
        {editable && <button className="icon-btn danger" type="button" disabled={task.busy}
          aria-label={t('directory-sync.removeChild',{name:group.name})} onClick={()=>update(group,false)}><Icon name="close" /></button>}
      </li>)}
    </ul>}
    {children.hasMore && <button className="text-btn" type="button" disabled={children.busy} onClick={children.more}>{t('workspace.more')}</button>}
    {editable && <form className="directory-sync-add-child" onSubmit={event=>{
      event.preventDefault();
      if (child && child.id!==parent.id) update(child,true);
    }}>
      <PickEntry path={groupDirectory} label={t('directory-sync.pickChild')} value={child?.id ?? ''} initial={child}
        onChange={entry=>setChild(entry.id?entry:undefined)} />
      <button className="btn primary" disabled={!child || child.id===parent.id || children.items.some(group=>group.id===child.id) || task.busy}>
        <Icon name="plus" />{t('directory-sync.addChild')}
      </button>
    </form>}
  </div>;
}
