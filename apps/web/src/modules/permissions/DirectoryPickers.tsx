import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';
import {PickEntry, type Named} from './controls';

export function DirectoryPicker({path, label, selected, change}: {
  path: string;
  label: string;
  selected: Named[];
  change: (items: Named[]) => void;
}) {
  const {t} = useText();
  function add(item: Named) {
    if (item.id && !selected.some(({id}) => id === item.id)) change([...selected, item]);
  }
  return <div className="stack">
    <PickEntry path={path} label={label} value="" onChange={add} />
    {selected.length > 0 && <ul className="perm-tokens">
      {selected.map(item => <li className="perm-token" key={item.id}>
        <span>{item.name}</span>
        <button aria-label={t('permissions.removeNamed', {name: item.name})} type="button"
          onClick={() => change(selected.filter(({id}) => id !== item.id))}>
          <Icon name="close" />
        </button>
      </li>)}
    </ul>}
  </div>;
}
