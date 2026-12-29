const paths = {
  layers: 'm12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5m-18 5 9 5 9-5',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  folder:
    'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  users:
    'M15 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m13-17a4 4 0 0 1 0 8m2 3a4 4 0 0 1 3 4v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  chevron: 'm9 18 6-6-6-6',
  down: 'm6 9 6 6 6-6',
  plus: 'M12 5v14M5 12h14',
  menu: 'M3 6h18M3 12h18M3 18h18',
  panel: 'M4 5h16v14H4zM9.5 5v14',
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v5m8-5v5m-7 6h.01m3 0h.01m3 0h.01',
  goalSchedule: 'M4 5h16v15H4zM4 9h16M8 3v4m8-4v4M8 17v-5h7l-2 2 2 2H8',
  close: 'm6 6 12 12M18 6 6 18',
  bell: 'M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9m-8 12a2 2 0 0 0 4 0',
  notificationHelp: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM9 9a3 3 0 1 1 4.3 2.7Q12 12.5 12 14m0 3h.01',
  mail: 'M3 5h18v14H3zM3 6l9 7 9-7',
  mailSchedule: 'M3 5h16v7M3 5v12h9M3 6l8 6 8-6M21 17a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm-4-2v2l1 1',
  phone: 'M7 2h10v20H7zM11 18h2',
  settings: 'M4 6h6m4 0h6M4 12h12m4 0h1M4 18h2m4 0h10M10 3v6m6 0v6M6 15v6',
  book: 'M4 4h14a2 2 0 0 1 2 2v14H6a2 2 0 0 1-2-2V4Zm0 13h16M8 8h8',
  graphApi: 'M12 2 3 7v10l9 5 9-5V7l-9-5ZM12 5 5 17h14L12 5Z',
  gauge: 'M4 18a8 8 0 1 1 16 0H4Zm8-3 4-5M6 14h1m4-4v1m6 3h1',
  link: 'm9 15 6-6m-6 4-2 2a3 3 0 0 1-4-4l4-4a3 3 0 0 1 4 0m2 4 2-2a3 3 0 0 0-4-4',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  profile:
    'M20 21v-2a5 5 0 0 0-5-5H9a5 5 0 0 0-5 5v2m12-14a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  logout: 'm14 8 4 4-4 4m-6-4h10M10 4H4v16h6',
  dots: 'M5 12h1m5 0h1m5 0h1',
  file: 'M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6',
  image: 'M3 4h18v16H3zM3 16l6-6 4 4 2-2 6 6M15 8h.01',
  video: 'M3 5h18v14H3zM10 9l5 3-5 3z',
  download: 'M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5',
  importData: 'M3 12h10m-4-4 4 4-4 4m5-9h6v14h-6',
  archive: 'M3 4h18v5H3zM5 9v11h14V9m-9 4h4',
  lock: 'M6 10h12v11H6zM8 10V7a4 4 0 1 1 8 0v3',
  bolt: 'm13 2-9 12h7l-1 8 10-12h-7l1-8Z',
  bookmark: 'M6 4h12v16l-6-4-6 4V4Z',
  star: 'm12 3 2.7 5.6 6.2.9-4.5 4.3 1.1 6.2-5.5-2.9-5.5 2.9 1.1-6.2-4.5-4.3 6.2-.9L12 3Z',
  flag: 'M5 21V4h14l-3 4 3 4H5',
  checkSquare: 'M4 4h16v16H4zM8 12l3 3 5-6',
  bug: 'M9 6 7 3m8 3 2-3M5 10H2m20 0h-3M5 15H2m20 0h-3M6 19l-3 2m15-2 3 2M12 10v11M5 12a7 7 0 1 1 14 0v2a7 7 0 0 1-14 0z',
  copy: 'M8 8h12v13H8zM16 8V3H3v14h5',
  audit: 'M8 5H5v16h14V5h-3M8 3h8v4H8zM8 12h8m-8 4h8',
  bot: 'M5 8h14v11H5zM12 8V4m-2 0h4M2 12v3m20-3v3M8 12h1m6 0h1m-7 4h6',
  language: 'M3 5h12M9 3v2m4 0c0 5-4 9-9 12m2-9c2 4 4 6 7 8m1 5 4-10 4 10m-6.5-3h5',
  globe:
    'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-18 0h18m-9-9a18 18 0 0 1 0 18 18 18 0 0 1 0-18Z',
  home: 'M3 11.5 12 4l9 7.5M5.5 9.5V20h13V9.5M10 20v-5h4v5',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  edit: 'M4 16.5V20h3.5L19 8.5 15.5 5 4 16.5ZM13.5 7l3.5 3.5',
  board: 'M4 4h16v16H4zM9.5 4v16M14.5 4v16',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-15v5l3 2',
  chart: 'M4 20h16M7 16v-4m5 4V7m5 9v-6',
  info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-5v-5m0-3.5v.01',
  siteBackup: 'M4 5h16v6H4zM4 13h16v6H4zM7 8h.01M7 16h.01M12 8h5m-5 8h5',
  cluster: 'M3 4h8v6H3zM13 4h8v6h-8zM8 15h8v6H8zM7 10v2h10v-2m-5 2v3M5 7h.01m10 0h.01m-5 11h.01',
  maintenance: 'm6 19 4-15h4l4 15M4 20h16M8 13h8m-7-4h6',
  warning: 'M12 3 2 20h20L12 3Zm0 6v5m0 3v.01',
  shield: 'M12 3 5 6v5c0 4.5 3 8 7 10 4-2 7-5.5 7-10V6l-7-3Zm-3 9 2 2 4-4',
  workflow: 'M3 4h7v5H3zM14 15h7v5h-7zM6.5 9v3.5A2.5 2.5 0 0 0 9 15h5',
  fields: 'M4 5h16v5H4zM4 14h16v5H4zM7 7.5h5M7 16.5h7',
  broadcast: 'M12 12h.01M8.5 15.5a5 5 0 0 1 0-7m7 0a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8m12.8 0a9 9 0 0 1 0 12.8',
  git: 'M6 3v12m12-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm12-12a9 9 0 0 1-9 9',
  puzzle: 'M4 8h4V6.5a2 2 0 1 1 4 0V8h4v4h1.5a2 2 0 1 1 0 4H16v4H4z',
  plug: 'M9 3v5m6-5v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4',
  key: 'M15 15a6 6 0 1 0-5.6-3.9L3 17.5V21h3.5v-2h2v-2h2l1.9-1.9A6 6 0 0 0 15 15Zm1-7.5h.01',
  userPlus: 'M15 20H3v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2ZM12 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm3 3h7m-3.5-3.5v7',
  automation: 'M4 4h16v16H4zM10 8l6 4-6 4V8Z',
  delegatedKey: 'M13 8a4 4 0 1 0-7 3L2 15v3h3v-2h2l3-3a4 4 0 0 0 3-5Zm1 9h8m-3-3 3 3-3 3',
  identityCard: 'M3 5h18v14H3zM10 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM5 16q3-4 6 0m3-6h4m-4 4h4',
  shieldLayers: 'm12 3 7 3v5c0 4-3 7-7 9-4-2-7-5-7-9V6l7-3Zm-4 7 4-2 4 2-4 2-4-2Zm0 4 4 2 4-2',
  nodes: 'M12 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM5.5 21a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm13 0a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM10.8 7.7l-4.1 8.4m6.5-8.4 4.1 8.4M8 18.5h8',
  dashboard: 'M3 3h8v10H3zM13 3h8v6h-8zM13 11h8v10h-8zM3 15h8v6H3z',
  ranking: 'M4 6h16M4 12h11M4 18h6M19 13v7m-3-3 3 3 3-3',
  search: 'm21 21-4.5-4.5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
  chat: 'M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12ZM8 10h8M8 14h5',
  screen: 'M3 4h18v16H3zM3 9h18M9 9v11',
  screenSchemes: 'M3 4h18v16H3zM9 4v16M15 4v16',
  typeScreens: 'M3 12V4h8l10 10-8 8-10-10ZM7.5 7.5h.01',
  sync: 'M20 11a8 8 0 0 0-14.3-4.9L4 8m0-5v5h5M4 13a8 8 0 0 0 14.3 4.9L20 16m0 5v-5h-5',
  context: 'M12 2 3 7v10l9 5 9-5V7l-9-5Zm0 10 9-5m-9 5v10m0-10L3 7',
  hierarchy: 'M10 3h4v4h-4zM3 17h4v4H3zm7 0h4v4h-4zm7 0h4v4h-4zM12 7v10M5 17v-4h14v4',
  filter: 'M3 5h18l-7 8v6l-4 2v-8L3 5Z',
  projectCategories: 'M3 6h7l2 3h9v10H3zM3 6V4h16v5M7 13h7',
  projectTemplates: 'M5 5h14v14H5zM5 10h14M10 10v9m-3-12h.01m2 0h.01',
  projectTrash: 'M5 7h14m-13 0 1 14h10l1-14M9 7V4h6v3m-5 4v6m4-6v6',
  template: 'M6 3h9l4 4v14H6zM14 3v5h5M9 13h7m-7 4h5',
  sparkles: 'm12 3 1.8 4.7 4.7 1.8-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8Zm7 12 .8 2.2 2.2.8-2.2.8L19 21l-.8-2.2L16 18l2.2-.8Z',
} as const;
export type IconName = keyof typeof paths;
export function Icon({ name }: { name: IconName }) {
  return (
    <svg
      className="icon"
      data-icon={name}
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
