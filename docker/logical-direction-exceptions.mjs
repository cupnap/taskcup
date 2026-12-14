const chartCoordinates = {
  'modules/dashboard/GadgetCharts.tsx': ['left: `${x}%`', 'left: `${age.position(tick)}%`'],
  'modules/dashboard/WidgetData.tsx': ['left: `${x(index)}%`'],
  'modules/timeline/Gantt.tsx': ['left: x, width', 'left: x, top: y + timelineTrackHeight', 'left: todayX'],
};
const viewportCoordinates = {
  'modules/issue-ops/IssueActions.tsx': ["left:x+'px', top:y+'px'"],
  'ui/editor/floating.tsx': ['left: position.left, top: position.top'],
};
const centeredMarkers = {
  'modules/dashboard/style.css': ['left: 50%; height: 12px'],
  'modules/timeline/gantt.css': ['left: 0;\n  transform: translateX(-50%)'],
};
const exceptions = {...chartCoordinates, ...viewportCoordinates, ...centeredMarkers};

export function physicalCoordinate(file, source, at) {
  return exceptions[file]?.some(declaration => source.startsWith(declaration, at)) ?? false;
}
