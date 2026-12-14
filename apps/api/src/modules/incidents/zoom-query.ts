import {registerQueryField} from '../query';

const expression='zoom_meeting.starts_at';
const join=`LEFT JOIN incident_zoom_issue_schedule zoom_meeting
  ON zoom_meeting.issue_id=i.id`;

registerQueryField('zoomMeeting', {
  kind:'date',label:'incidents.zoom.scheduledAt',expression,join,sort:expression,sortJoin:join,history:{key:'zoomMeeting'},compactRows:true,
  column:{expression,join,date:'time'},
});
