-- A transfer begun before people were matched by address showed in its preview everyone the source had, and whoever the user
-- did not choose stayed external, whether a comment, a worklog or the history named them. Such a transfer matches nobody by
-- address until its settings are saved again, and a replica of the earlier release that begins one meanwhile leaves it so.
ALTER TABLE peer_project_passes ADD COLUMN IF NOT EXISTS match_people boolean NOT NULL DEFAULT false;

-- Authors and assignees of the transferred issues who had an account and were not chosen: the settings show them external
-- instead of suggesting the account, so saving the settings keeps the choice.
UPDATE peer_project_passes p SET mapping=p.mapping||jsonb_build_object('externalPeople',external.ids)
FROM (
  SELECT b.site_id,jsonb_agg(DISTINCT person.value->>'id') AS ids
  FROM peer_project_issue_versions v JOIN peer_sync_bindings b ON b.id=v.binding_id
  JOIN peer_project_passes own ON own.site_id=b.site_id
  CROSS JOIN LATERAL unnest(ARRAY[v.source_author,v.source_creator,v.source_assignee]) person(value)
  JOIN users u ON u.email=lower(person.value->>'email')
  WHERE NOT coalesce(own.mapping->'people','{}') ? (person.value->>'id')
  GROUP BY b.site_id
) external WHERE external.site_id=p.site_id;
