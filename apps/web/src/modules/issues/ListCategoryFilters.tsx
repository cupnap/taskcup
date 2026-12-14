import {categoryIdSchema, type CategoryOption} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useResource} from '../../ui/hooks';
import {useCategoryOptions} from '../categories/issue-extensions';

export function ListCategoryFilters({projectId,base,revision,categoryFilter,grouped,choose,group}:{
  projectId:string; base:string; revision:number; categoryFilter:string; grouped:boolean;
  choose:(id:string)=>void; group:(enabled:boolean)=>void;
}) {
  const {t} = useText();
  const categories = useCategoryOptions(projectId,revision);
  const currentCategory = useResource<CategoryOption>(categoryIdSchema.safeParse(categoryFilter).success &&
    !categories.items.some(item => item.id === categoryFilter) ? base + '/categories/' + categoryFilter : null);
  if (!categories.items.length && !categoryFilter && !grouped) return null;
  return <div className="category-list-filters">
    <label>
      <span>{t('categories.field')}</span>
      <select value={categoryFilter} onChange={event => choose(event.currentTarget.value)}>
        <option value="">{t('categories.any')}</option>
        <option value="uncategorized">{t('categories.uncategorized')}</option>
        {currentCategory.data && <option value={currentCategory.data.id}>{currentCategory.data.name}</option>}
        {categories.items.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
      </select>
    </label>
    {categories.hasMore && <button type="button" className="text-btn" disabled={categories.busy} onClick={categories.more}>
      {t('categories.more')}
    </button>}
    <label><input type="checkbox" checked={grouped} onChange={event => group(event.currentTarget.checked)} />
      {t('categories.group')}
    </label>
  </div>;
}
