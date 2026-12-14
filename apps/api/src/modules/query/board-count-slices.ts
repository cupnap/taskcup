type Bind = (value: unknown) => string;
type Weighted = readonly (readonly [string, number])[];

export type CountAxes = {
  labels: string[];
  // NULL is a partition for unassigned issues. The remaining assigned issues,
  // outside these explicitly referenced IDs, all evaluate identically.
  assignees: (string | null)[];
};
export type CountGrant = {id: string; general: boolean; author: boolean; assignee: boolean};

// A person slice is stored for one person kind; a label slice is stored for
// up to two labels. Wider label intersections are read from the issues.
const storedLabels = 2;
type PersonSlice = {projects: string; kind: number; person: string | null; author: string; splits: Weighted};
type LabelSlice = {tags: readonly string[]; splits: Weighted};

// The sprints holding the counted issues of the projects, one index probe
// per sprint. Completed sprints have no counters in the overview; a deleted
// sprint still counts as unscheduled until its background transfer clears
// membership. Other projects' sprints are never read.
export function countedSprints(projects: string, status = "s.status IN ('active','planned') OR s.deleted_at IS NOT NULL") {
  return `SELECT project.id AS project_id,c.id FROM (${projects}) project
    CROSS JOIN LATERAL board_counted_sprints(project.id) c(id)
    WHERE EXISTS (SELECT FROM (SELECT status,deleted_at FROM board_sprints WHERE id=c.id OFFSET 0) s WHERE ${status})`;
}

function labelSlices(tags: readonly string[]): LabelSlice[] {
  const subsets = (items: readonly string[]): string[][] =>
    items.reduce<string[][]>((all, item) => [...all, ...all.map(subset => [...subset, item])], [[]]);
  // Möbius inversion: the issues with exactly the labels T of a referenced
  // set are the signed sum of the issues with at least each superset U of T.
  return subsets(tags).map(subset => ({
    tags: subset,
    splits: subsets(subset).map(exact => [exact.length ? `ARRAY[${exact.join(',')}]` : 'ARRAY[]::text[]',
      (subset.length - exact.length) % 2 ? -1 : 1] as const),
  }));
}

function bucketPredicate(person: PersonSlice, labels: LabelSlice) {
  const [first, second] = labels.tags;
  return [
    'b.person_kind=' + person.kind,
    person.person === null ? 'b.person_id IS NULL' : 'b.person_id=' + person.person,
    first ? 'b.label=' + first : 'b.label IS NULL',
    second ? 'b.second_label=' + second : 'b.second_label IS NULL',
  ].join(' AND ');
}

function issuePredicate(person: PersonSlice, labels: LabelSlice) {
  const assignee = person.person === null ? 'r.assignee_id IS NULL' : 'r.assignee_id=' + person.person;
  return [
    ['true', assignee, 'r.author_id=' + person.person, `r.author_id=${person.person} AND r.assignee_id=${person.person}`][person.kind]!,
    `r.labels @> ARRAY[${labels.tags.join(',')}]`,
  ].join(' AND ');
}

function personSlices(grants: readonly CountGrant[], actorId: string, {assignees}: CountAxes, bind: Bind): PersonSlice[] {
  // This value represents the remaining assignees. Even if a stored ID has
  // this value, none of the predicates in this plan tests for it.
  const referenced = new Set(assignees);
  let suffix = 0;
  const placeholder = () => '00000000-0000-0000-0000-' + suffix.toString(16).padStart(12, '0');
  while (referenced.has(placeholder())) suffix++;
  let remaining: string | undefined;
  const other = () => assignees.length ? remaining ??= bind(placeholder()) + '::uuid' : 'NULL::uuid';
  const nobody = 'NULL::uuid';
  const slices: PersonSlice[] = [];
  const add = (rows: readonly CountGrant[], slice: () => Omit<PersonSlice, 'projects'>) => {
    if (rows.length) slices.push({projects: bind(rows.map(({id}) => id)) + '::uuid[]', ...slice()});
  };
  const general = grants.filter(grant => grant.general);
  add(general, () => ({kind: 0, person: null, author: nobody, splits: [[other(), 1]]}));
  for (const id of assignees) add(general, () => ({
    kind: 1, person: id === null ? null : bind(id) + '::uuid', author: nobody, splits: [[other(), -1], ['b.person_id', 1]],
  }));
  // Personal grants support partitions only by the viewer as the assignee.
  // The viewer's authored issues split into those also assigned to them
  // (kind 3) and the rest.
  const personal = grants.filter(grant => !grant.general);
  if (!personal.length) return slices;
  const viewer = bind(actorId) + '::uuid';
  const authored = personal.filter(grant => grant.author);
  add(personal.filter(grant => grant.assignee), () => ({kind: 1, person: viewer, author: nobody, splits: [[viewer, 1]]}));
  add(authored, () => ({kind: 2, person: viewer, author: viewer, splits: [[other(), 1]]}));
  add(authored.filter(grant => grant.assignee), () => ({kind: 3, person: viewer, author: viewer, splits: [[other(), -1]]}));
  if (assignees.length) add(authored.filter(grant => !grant.assignee), () => ({
    kind: 3, person: viewer, author: viewer, splits: [[other(), -1], [viewer, 1]],
  }));
  return slices;
}

export function boardCountSlices(grants: readonly CountGrant[], actorId: string, axes: CountAxes, bind: Bind) {
  if (!grants.length) return `SELECT NULL::uuid AS project_id,NULL::uuid AS status_id,NULL::uuid AS type_id,
    NULL::uuid AS priority_id,NULL::uuid AS security_level_id,NULL::uuid AS board_sprint_id,NULL::uuid AS author_id,
    NULL::uuid AS assignee_id,NULL::text[] AS labels,0::bigint AS issue_count,0::numeric AS points WHERE false`;
  // Byte order matches the label pairs the trigger stores.
  const tags = [...axes.labels].sort((a, b) => Buffer.from(a).compare(Buffer.from(b))).map(label => bind(label) + '::text');
  const wide = tags.length > storedLabels;
  const all = bind(grants.map(({id}) => id)) + '::uuid[]';
  const sprints = 'ARRAY(SELECT id FROM overview_sprints o WHERE o.project_id=p.id)';
  const persons = personSlices(grants, actorId, axes, bind);
  const slices = persons.flatMap(person => labelSlices(tags).map(labels => {
    const weights = person.splits.flatMap(([assignee, p]) =>
      labels.splits.map(([set, l]) => `(${assignee},${set},${p*l})`)).join(',');
    const rows = labels.tags.length > storedLabels
      ? `SELECT r.project_id,r.status_id,r.type_id,r.priority_id,r.security_level_id,r.board_sprint_id,
          ${person.kind === 1 ? 'r.assignee_id' : 'NULL::uuid'} AS person_id,count(*) AS issue_count,
          sum(coalesce(r.story_points::numeric,0)) AS points
        FROM overview_wide_labels r WHERE r.project_id=p.id AND ${issuePredicate(person, labels)}
          AND (r.board_sprint_id IS NULL OR r.board_sprint_id=ANY(${sprints}))
        GROUP BY 1,2,3,4,5,6,7`
      : `SELECT b.* FROM board_issue_counts b
        WHERE b.project_id=p.id AND ${bucketPredicate(person, labels)} AND b.board_sprint_id IS NULL
        UNION ALL
        SELECT b.* FROM board_issue_counts b
        WHERE b.project_id=p.id AND ${bucketPredicate(person, labels)} AND b.board_sprint_id=ANY(${sprints})`;
    return `SELECT b.project_id,b.status_id,b.type_id,b.priority_id,b.security_level_id,b.board_sprint_id,
      ${person.author} AS author_id,s.assignee_id,s.labels,b.issue_count*s.weight AS issue_count,b.points*s.weight AS points
      FROM unnest(${person.projects}) p(id) CROSS JOIN LATERAL (${rows} OFFSET 0) b
      CROSS JOIN LATERAL (VALUES ${weights}) s(assignee_id,labels,weight)`;
  })).join('\nUNION ALL\n');
  // A triple label intersection is read from the issues with all three
  // labels: each lookup reads the label index, not the projects' issues.
  const triples = tags.flatMap((a, i) => tags.slice(i + 1).flatMap((b, j) => tags.slice(i + j + 2)
    .map(c => `SELECT board_issues_with_labels(ARRAY[${a},${b},${c}])`)));
  return `WITH overview_sprints AS MATERIALIZED (${countedSprints('SELECT unnest(' + all + ') AS id')})${wide ? `,
    overview_wide_labels AS MATERIALIZED (
      SELECT i.* FROM unnest(ARRAY(${triples.join(' UNION ')})) x(id)
      CROSS JOIN LATERAL (SELECT * FROM issues WHERE id=x.id OFFSET 0) i
      WHERE i.project_id=ANY(${all}) AND i.deleted_at IS NULL AND i.archived_at IS NULL
    )` : ''}
    ${slices}`;
}
