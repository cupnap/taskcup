export const teamsPath = '/teams';
export const peoplePath = teamsPath + '/people';
export const teamPath = (id: string) => teamsPath + '/' + encodeURIComponent(id);
export const hierarchyPath = '/admin/issue-hierarchy';
export const searchPath = (path: string, q: string) => path + (q ? '?' + new URLSearchParams({q}) : '');
