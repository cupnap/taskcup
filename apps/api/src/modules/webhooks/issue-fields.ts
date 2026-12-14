export const normalFields = ['title','description','typeId','statusId','priorityId','labels','dueDate','resolvedAt','assigneeId','authorId','resolution',
  'startDate','environment','epicName','epicColor','epicStatus','flagged','fixVersions','affectedVersions','originalEstimate','remainingEstimate',
  'projectId','key','archivedAt','deletedAt','rank'];

// The wire contract intentionally excludes permission levels, linked issues,
// parents, attachment metadata and profile details.
export const issueFields = `jsonb_build_object(
    'title',i.title,'description',i.description,'descriptionDoc',i.description_doc,'descriptionPlain',i.description_plain,'typeId',i.type_id,'statusId',i.status_id,
    'priorityId',i.priority_id,'resolutionId',i.resolution_id,'labels',i.labels,'dueDate',i.due_date::text,
    'resolvedAt',to_char(i.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'assigneeId',i.assignee_id,'authorId',i.author_id,'creatorId',coalesce(i.creator_id,i.author_id)) ||
    jsonb_strip_nulls(jsonb_build_object(
      'startDate',i.start_date::text,'targetStart',i.target_start::text,'targetEnd',i.target_end::text,
      'environment',i.environment,'flagged',nullif(i.flagged,false),
      'epicName',i.epic_name,'epicColor',i.epic_color,'epicStatus',i.epic_status))`;
