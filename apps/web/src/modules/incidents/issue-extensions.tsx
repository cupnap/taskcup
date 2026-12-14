import type {IssueWebExtensions} from '../issues/extensions';
import {ZoomIssueMeeting} from './ZoomIssueMeeting';
import {SentryIssueLink} from './SentryIssueLink';

export default {
  detailFields:[
    {id:'incidents.zoom',order:84,retainOnRefresh:true,Field:ZoomIssueMeeting},
    {id:'incidents.sentry',order:85,retainOnRefresh:true,Field:SentryIssueLink},
  ],
} satisfies IssueWebExtensions;
