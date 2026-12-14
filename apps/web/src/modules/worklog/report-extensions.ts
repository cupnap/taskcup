import {TimeTrackingReportPage, UserWorkloadPage, VersionWorkloadPage} from './Reports';

export default [
  {kind: 'timeTracking', label: 'worklog.timeTracking', Component: TimeTrackingReportPage},
  {kind: 'userWorkload', label: 'worklog.userWorkload', Component: UserWorkloadPage},
  {kind: 'versionWorkload', label: 'worklog.versionWorkload', Component: VersionWorkloadPage},
] as const;
