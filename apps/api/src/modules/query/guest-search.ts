import {registeredPerson} from '../../core/selectable-people';
import {projectDirectoryPeople} from '../../core/guest-access';
import {legacySafeSearchText} from './document-backfill';

export const guestSearchRoster = (viewer: string) =>
  `SELECT roster.user_id FROM (${projectDirectoryPeople('(SELECT project_id FROM policy_guests WHERE user_id=' + viewer + '::uuid)')}) roster
   JOIN users u ON u.id=roster.user_id WHERE ${registeredPerson('u')}`;

// Only guest searches need to reconstruct a projection whose stored display names
// no longer belong to their directory. Ordinary documents keep their indexed text.
export function guestSearchText(source: 'issue'|'comment') {
  const [text, doc, id, unchecked] = source === 'issue'
    ? ['i.description','i.description_doc','i.id','i.unchecked_mentions']
    : ['c.body','c.body_doc','c.issue_id','c.unchecked_mentions'];
  const allowed = 'SELECT user_id FROM query_guest_roster';
  const mention = 'strict $.** ? (@.type == "mention").attrs.id';
  const legacy = `CASE WHEN strpos(${text},'@[')>0 THEN (
    SELECT coalesce(string_agg(CASE WHEN part[2] IS NULL OR part[2]::uuid IN (${allowed})
      THEN part[1] ELSE '@…' END,'' ORDER BY ord),'')
    FROM regexp_matches(${text},'(@\\[([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})\\]|[^@]+|@)','g')
      WITH ORDINALITY AS tokens(part,ord)
  ) ELSE ${text} END`;
  return `(CASE WHEN ${doc} IS NULL THEN ${legacy} WHEN ${unchecked} OR NOT EXISTS (
    SELECT FROM jsonb_path_query(${doc},'${mention}') person
    WHERE NOT EXISTS (SELECT FROM query_guest_roster roster WHERE roster.user_id::text=lower(person #>> '{}'))
  ) THEN ${legacySafeSearchText(source)} ELSE (
    WITH RECURSIVE tree(node,pos) AS (
      SELECT ${doc},ARRAY[]::bigint[] UNION ALL
      SELECT child.node,t.pos||child.ord FROM tree t
        CROSS JOIN LATERAL jsonb_array_elements(t.node->'content') WITH ORDINALITY child(node,ord)
    )
    SELECT trim(coalesce(string_agg(CASE node->>'type'
      WHEN 'text' THEN node->>'text'
      WHEN 'mention' THEN '@'||coalesce(u.name,'…')
      WHEN 'emoji' THEN coalesce(node #>> '{attrs,text}',node #>> '{attrs,shortName}')
      WHEN 'status' THEN node #>> '{attrs,text}'
      WHEN 'date' THEN to_char(to_timestamp((node #>> '{attrs,timestamp}')::double precision/1000) AT TIME ZONE 'UTC','YYYY-MM-DD')
      WHEN 'media' THEN a.name WHEN 'mediaInline' THEN a.name
      WHEN 'expand' THEN E'\\n'||coalesce(node #>> '{attrs,title}','')
      WHEN 'taskItem' THEN E'\\n'||CASE WHEN node #>> '{attrs,state}'='DONE' THEN '☑ ' ELSE '☐ ' END
      WHEN 'tableCell' THEN ' | ' WHEN 'tableHeader' THEN ' | '
      WHEN 'tableRow' THEN E'\\n' WHEN 'heading' THEN E'\\n' WHEN 'paragraph' THEN E'\\n'
      WHEN 'hardBreak' THEN E'\\n' WHEN 'codeBlock' THEN E'\\n' ELSE '' END,'' ORDER BY pos),''),E' \\n\\t')
    FROM tree
    LEFT JOIN issue_attachments a ON a.issue_id=${id} AND node->>'type' IN ('media','mediaInline')
      AND a.id::text=lower(node #>> '{attrs,id}')
    LEFT JOIN users u ON node->>'type'='mention' AND u.id::text=lower(node #>> '{attrs,id}') AND u.id IN (${allowed})
  ) END)`;
}

export function guestRosterRegistration(guest: boolean, actorId: string, bind: (value: string) => string,
  relate: (name: string, sql: () => string) => string,
) {
  return () => {
    if (guest) relate('query_guest_roster', () => guestSearchRoster(bind(actorId)));
    return guest;
  };
}
