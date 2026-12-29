import type {ProjectSectionGroup} from '../../feature';
import type {IconName} from '../../ui/icon';

export type MenuGroup = ProjectSectionGroup | 'project' | 'apps' | 'settings';
export type ProjectSection = {
  id: string;
  label: string;
  icon?: IconName;
  primary?: boolean;
  group: MenuGroup;
};
type Fits = (ids: readonly string[], withMenu: boolean) => boolean;

const compactLimit = 8;
const menuGroups: readonly MenuGroup[] = ['development', 'project', 'apps', 'settings'];

export function openSection(sections: readonly ProjectSection[], base: string, pathname: string) {
  const path = pathname.replace(/\/+$/, '');
  return sections
    .filter(({id}) => id ? path === base + '/' + id || path.startsWith(base + '/' + id + '/') : path === base)
    .sort((a, b) => b.id.length - a.id.length)[0]?.id;
}

export function arrangeSections(sections: readonly ProjectSection[], {saved, current, fits}: {
  saved?: readonly string[] | null; current?: string; fits: Fits;
}) {
  if (!saved && sections.length <= compactLimit && fits(sections.map(({id}) => id), false))
    return {bar: [...sections], menu: undefined};
  const chosen = saved
    ? saved.flatMap(id => sections.find(section => section.id === id) ?? [])
    : sections.filter(section => section.primary);
  if (!saved && chosen.length === sections.length && fits(chosen.map(({id}) => id), false))
    return {bar: chosen, menu: undefined};
  const opened = sections.find(({id}) => id === current);
  const barOf = (count: number) => {
    const shown = chosen.slice(0, count);
    return opened && !shown.includes(opened) ? [...shown, opened] : shown;
  };
  let count = chosen.length;
  while (count > 0 && !fits(barOf(count).map(({id}) => id), true)) count--;
  const bar = barOf(count);
  const rest = sections.filter(section => !bar.includes(section) && !chosen.includes(section));
  return {
    bar,
    menu: {
      overflow: chosen.filter(section => !bar.includes(section)),
      groups: menuGroups.map(group => ({group, sections: rest.filter(section => section.group === group)}))
        .filter(entry => entry.sections.length > 0),
    },
  };
}

// Sections another project offers stay in the saved list, each after the section it followed.
export function mergeSavedSections(next: readonly string[], saved: readonly string[], available: readonly string[]) {
  const merged = [...next];
  saved.forEach((id, index) => {
    if (available.includes(id) || merged.includes(id)) return;
    const previous = saved.slice(0, index).reverse().find(entry => merged.includes(entry));
    merged.splice(previous === undefined ? 0 : merged.indexOf(previous) + 1, 0, id);
  });
  return merged;
}
