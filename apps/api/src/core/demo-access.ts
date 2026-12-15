import {demoMode} from './demo-mode';

// Used by directory, activity, search suggestions and mention resolution.
export function demoPeopleFilter(actor: string, person: string) {
  return demoMode() ? `(${person} IN (SELECT user_id FROM demo_people WHERE visit_id=${actor}))` : 'true';
}

export function demoSiteDirectoryFilter() {
  return demoMode() ? 'false' : 'true';
}
