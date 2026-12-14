import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {customFieldKindSchema, type CustomFieldKind, type CustomFieldOption} from '@taskcup/shared';
import {resolve} from 'node:path';
import type {Pool} from 'pg';
import {customFieldStorage} from '../src/modules/customfields';
import {seedPerfIssues} from '../src/seed-perf';
import {seedGrowingBuilds} from './devops-growth-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

export const issueCount = 200_000;
export const categoryNames = ['Логистика', 'Запчасти'] as const;
export const trackedParents = 250;
const subtasksPerParent = 16;
export const trackedSubtasks = trackedParents * subtasksPerParent;
export const tableNames = [
  'projects', 'project_keys', 'project_categories', 'project_members', 'users', 'permission_groups', 'issues', 'issue_comments', 'query_documents', 'query_issue_substrings',
  'query_document_issue_rows',
  'issue_statuses', 'issue_types', 'issue_priorities', 'issue_resolutions',
  'boards', 'board_sprints', 'board_sprint_history', 'issue_links', 'issue_link_types',
  'project_components', 'issue_components', 'vcs_issue_links', 'vcs_items', 'vcs_repositories',
  'devops_records', 'devops_issue_links', 'devops_issue_evidence',
  'release_versions', 'release_issue_versions', 'issue_votes', 'issue_watchers', 'issue_properties',
  'issue_attachments', 'issue_checklist_items', 'permission_levels', 'issue_security_schemes', 'issue_security_scheme_levels', 'worklog_entries', 'worklog_estimates', 'worklog_subtask_totals',
  'customfield_definitions', 'customfield_contexts', 'customfield_values', 'teams', 'team_members',
  'issue_history', 'query_issue_views', 'query_comment_activity', 'issue_forms', 'form_templates', 'incident_zoom_meetings', 'incident_zoom_issue_schedule', 'issue_remote_links',
] as const;

const longText = 'Проверить температурный журнал и сверить показания с актом экспедитора. '.repeat(6).trim();
type Sample = {
  name: string;
  values: [unknown, unknown];
  options?: CustomFieldOption[];
};
const literal = JSON.stringify;
function options(first: string, second: string) {
  return [first, second].map(name => ({id: randomUUID(), name})) as [CustomFieldOption, CustomFieldOption];
}
function sample(name: string, a: unknown, b: unknown): Sample {
  return {name, values: [a, b]};
}
function choice(name: string, a: string, b: string, multiple = false): Sample {
  const choices = options(a, b);
  const [first, second] = choices;
  return {...sample(name, multiple ? [first.id] : first.id, multiple ? [second.id] : second.id), options: choices};
}
export const choiceNames = ['Альфа', 'Бета', 'Гамма'];
const choiceFieldName = 'Класс отправки';

const customNames = {
  text: 'Код склада',
  textarea: 'Инструкции по перевозке',
  number: 'Масса груза',
  date: 'День погрузки',
  datetime: 'Сверка накладной',
  select: choiceFieldName,
  multiselect: 'Тарифы',
  version: 'Целевая сборка',
  versions: 'Затронутые сборки',
  user: 'Куратор рейса',
  users: 'Координаторы терминала',
  labels: 'Условия хранения',
  url: 'Ссылка на накладную',
  cascade: 'Адрес терминала',
  radio: 'Тип упаковки',
  checkboxes: 'Проверки передачи',
  group: 'Подразделение',
  groups: 'Сменные группы',
  project: 'Проект получателя',
  readonly: 'Код маршрута ERP',
  'hidden-switch': 'Автоматическое согласование',
} as const satisfies Record<CustomFieldKind, string>;

const refs = {personA: 'Инспектор Накладных', personB: 'Помощник Курьера', groupA: 'Отправка', groupB: 'Приёмка',
  projectA: 'FLEET', projectB: 'DEPOT'};
const raw = {
  textA: 'Склад у северной рампы', textB: 'Склад у южной рампы',
  numberA: 320.75, numberB: 425.25,
  dateA: '2025-10-06', dateB: '2025-10-07',
  timeA: '2025-10-06T09:15:00Z', timeB: '2025-10-07T14:45:00Z',
  labelA: 'охлаждение', labelB: 'стекло',
  urlA: 'https://warehouse.example.test/note/outgoing', urlB: 'https://warehouse.example.test/note/incoming',
  erpA: 'ERP-РЕЙС-452', erpB: 'ERP-РЕЙС-725',
};
const aliases = {
  multiselect: ['Городская доставка', 'Международная доставка'],
  radio: ['Термоконтейнер', 'Конверт'],
  checkboxes: ['Накладная сверена', 'Пломба сверена'],
  cascade: ['Испания', 'Севилья', 'Сербия', 'Белград'],
} as const;

export const versionNames = ['Отгрузка 4.0', 'Отгрузка 4.1'] as const;
export const teamNames = ['Междугородняя доставка', 'Возврат оборудования'] as const;

async function seedTeamChoices(pool: Pool, owner: string) {
  await pool.query("INSERT INTO issue_hierarchy_levels(level,name) VALUES (2,'Инициатива')");
  await pool.query("UPDATE issue_type_catalogue SET hierarchy_override=2 WHERE name='История'");
  const {rows} = await pool.query<{id: string}>('INSERT INTO teams(name) VALUES ($1),($2) RETURNING id', [...teamNames]);
  const ids = rows.map(({id}) => id);
  await pool.query('INSERT INTO team_members(team_id,user_id) SELECT unnest($1::uuid[]),$2', [ids,owner]);
  return ids;
}

export const customOperands: Record<CustomFieldKind, string> = {
  text: literal(raw.textA), textarea: literal(longText), number: String(raw.numberA), date: literal(raw.dateA),
  datetime: literal(raw.timeA), select: literal(choiceNames[0]),
  multiselect: literal(aliases.multiselect[0]), user: literal(refs.personA), users: literal(refs.personA),
  version: literal(versionNames[0]), versions: literal(versionNames[0]),
  labels: literal(raw.labelA), url: literal(raw.urlA), cascade: literal(aliases.cascade[0]),
  radio: literal(aliases.radio[0]), checkboxes: literal(aliases.checkboxes[0]),
  group: literal(refs.groupA), groups: literal(refs.groupA), project: literal(refs.projectA),
  readonly: literal(raw.erpA), 'hidden-switch': '',
};

async function seedRegistry(pool: Pool, selectedFieldsOnly = false, fixtureClock?: string, includeNewFields = true) {
  await disablePerfAutoAnalyze(pool, tableNames);
  const project = await seedPerfIssues(pool, 'FLEET', 0, {analyze: false});
  const depot = await seedPerfIssues(pool, 'DEPOT', 0, {analyze: false});
  await pool.query(`WITH categories AS (
    INSERT INTO project_categories(name) SELECT unnest($1::text[]) RETURNING id,name
  ) UPDATE projects p SET category_id=c.id FROM categories c
    WHERE (p.id=$2 AND c.name=($1::text[])[1]) OR (p.id=$3 AND c.name=($1::text[])[2])`, [categoryNames,project.id,depot.id]);
  const {rows: [second]} = await pool.query<{id: string}>(
    "INSERT INTO users(name,email) VALUES($1,'dispatcher@example.test') RETURNING id", [refs.personB],
  );
  const {rows: groups} = await pool.query<{id: string}>(
    'INSERT INTO permission_groups(name) VALUES($1),($2) RETURNING id', [refs.groupA, refs.groupB],
  );
  await pool.query("UPDATE projects SET classification='confidential' WHERE id=$1", [project.id]);
  await seedCoreFields(pool, project.id, project.ownerId, second!.id, selectedFieldsOnly, fixtureClock, !selectedFieldsOnly && includeNewFields);
  await seedLinks(pool, project.id);
  await seedParticipation(pool, project.id, project.ownerId);
  if (selectedFieldsOnly) {
    await seedSelectedFields(pool, project.id, project.ownerId, second!.id);
    return;
  }
  if (includeNewFields) await seedExternalLinks(pool, project.id);

  const versions = await pool.query<{id: string}>(
    `INSERT INTO release_versions(project_id,name,position,released)
      VALUES($1,$2,1,true),($1,$3,2,false) RETURNING id`, [project.id, ...versionNames],
  );
  const [released, unreleased] = versions.rows.map(({id}) => id);
  await seedExtensions(pool, project.id, project.ownerId, includeNewFields);
  await pool.query(
    `INSERT INTO release_issue_versions(project_id,issue_id,field,version_id)
     SELECT $1,i.id,field,CASE WHEN i.number%4=1 THEN $2::uuid ELSE $3::uuid END
       FROM issues i CROSS JOIN (VALUES ('fixVersions'),('affectedVersions')) kinds(field)
       WHERE i.project_id=$1 AND i.number%4<>0`, [project.id, released, unreleased],
  );
  await pool.query(
    `INSERT INTO issue_properties(issue_id,key,value)
     SELECT id,'dispatch',jsonb_build_object('queue',jsonb_build_object('hours',CASE WHEN number%4=1 THEN 8 ELSE 16 END))
     FROM issues WHERE project_id=$1 AND number%4<>0`, [project.id],
  );
  await seedTrackedFields(pool, project.id, project.ownerId, second!.id);
  if (includeNewFields) await seedForms(pool, project.id);

  const [parentA, parentB] = options(aliases.cascade[0], aliases.cascade[2]);
  const [childA, childB] = options(aliases.cascade[1], aliases.cascade[3]);
  const selectOptions = choiceNames.map(name => ({id: randomUUID(), name}));
  const samples: Record<CustomFieldKind, Sample> = {
    text: sample(customNames.text, raw.textA, raw.textB),
    textarea: sample(customNames.textarea, longText, 'Загрузить после взвешивания, уведомить диспетчера.'),
    number: sample(customNames.number, raw.numberA, raw.numberB),
    date: sample(customNames.date, raw.dateA, raw.dateB),
    datetime: sample(customNames.datetime, raw.timeA, raw.timeB),
    select: {name: choiceFieldName, values: [selectOptions[0]!.id, selectOptions[1]!.id], options: selectOptions},
    multiselect: choice(customNames.multiselect, ...aliases.multiselect, true),
    version: sample(customNames.version, released, unreleased),
    versions: sample(customNames.versions, [released], [unreleased]),
    user: sample(customNames.user, project.ownerId, second!.id),
    users: sample(customNames.users, [project.ownerId], [second!.id]),
    labels: sample(customNames.labels, [raw.labelA, 'груз'], [raw.labelB]),
    url: sample(customNames.url, raw.urlA, raw.urlB),
    cascade: {
      ...sample(customNames.cascade, [parentA.id, childA.id], [parentB.id, childB.id]),
      options: [parentA, parentB, {...childA, parentId: parentA.id}, {...childB, parentId: parentB.id}],
    },
    radio: choice(customNames.radio, ...aliases.radio),
    checkboxes: choice(customNames.checkboxes, ...aliases.checkboxes, true),
    group: sample(customNames.group, groups[0]!.id, groups[1]!.id),
    groups: sample(customNames.groups, [groups[0]!.id], [groups[1]!.id]),
    project: sample(customNames.project, project.id, depot.id),
    readonly: sample(customNames.readonly, raw.erpA, raw.erpB),
    'hidden-switch': sample(customNames['hidden-switch'], true, false),
  };
  for (const kind of customFieldKindSchema.options) {
    const {name, values, options: fieldOptions} = samples[kind];
    const contextual = kind === 'select';
    const {rows: [field]} = await pool.query<{id: string}>(
      'INSERT INTO customfield_definitions(name,kind,owner_project_id,options) VALUES($1,$2,$3,$4) RETURNING id',
      [name, kind, project.id, JSON.stringify(contextual ? options('Резервный', 'Устаревший') : fieldOptions ?? [])],
    );
    if (contextual) await pool.query(
      'INSERT INTO customfield_contexts(field_id,name,project_ids,options) VALUES($1,$2,ARRAY[$3::uuid],$4)',
      [field!.id, 'Распределение рейсов', project.id, JSON.stringify(fieldOptions)],
    );
    const {column, comparison} = customFieldStorage[kind];
    const type = {text:'text', array:'text[]', number:'float8', date:'date', timestamp:'timestamptz', uuid:'uuid'}[comparison];
    const value = kind === 'hidden-switch' ? values.map(String) : values;
    const c = contextual ? 'i.number%3' : 'CASE WHEN i.number%4=1 THEN 1 ELSE 2 END';
    const filter = contextual ? 'i.number%12<>0' : 'i.number%4<>0';
    const last = contextual ? fieldOptions![2]!.id : null;
    const inserted = await pool.query(
      `INSERT INTO customfield_values(issue_id,field_id,value,${column})
       SELECT i.id,$1,to_jsonb(v.value),v.value FROM issues i
       CROSS JOIN LATERAL (SELECT CASE ${c} WHEN 1 THEN $3::${type} WHEN 2 THEN $4::${type} ELSE $5::${type} END AS value) v
       WHERE i.project_id=$2 AND ${filter}`,
      [field!.id, project.id, ...value, last],
    );
    assert.equal(inserted.rowCount, contextual ? 183_334 : 150_000, kind);
  }
}

// The dataset also stores every third issue as a subtask for the issue type functions.
export async function seedCoreFields(pool: Pool, project: string, owner: string, second: string, subtasks = false, fixtureClock?: string, addedFields = false) {
  const teamIds = await seedTeamChoices(pool,owner);
  await pool.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'member')", [project, second]);
  const parentIds = [4, 8].map(n => fixtureClock ? '9d2ddae0-3673-4814-9926-00000000000' + n : randomUUID());
  const levels = [randomUUID(), randomUUID()];
  const {rows:[scheme]} = await pool.query<{id:string}>(
    "INSERT INTO issue_security_schemes(name) VALUES('Видимость рейсов') RETURNING id");
  await pool.query(`WITH canonical AS (
      INSERT INTO issue_security_scheme_levels(scheme_id,name,principals)
      VALUES($4,'Склад',ARRAY['authenticated']),($4,'Диспетчеры',ARRAY['authenticated']) RETURNING id,name,principals
    ) INSERT INTO permission_levels(id,project_id,scheme_level_id,name,principals)
      SELECT CASE name WHEN 'Склад' THEN $1::uuid ELSE $2::uuid END,$3,id,name,principals FROM canonical`,
    [...levels,project,scheme!.id]);
  await pool.query('INSERT INTO project_issue_security_schemes(project_id,scheme_id) VALUES($1,$2)',[project,scheme!.id]);
  const sql = `WITH resolutions AS MATERIALIZED (
      SELECT id,legacy_key FROM issue_resolutions WHERE legacy_key IN ('done','duplicate')
    )
    INSERT INTO issues(id,project_id,number,type_id,status_id,priority_id,title,description,author_id,
      assignee_id,parent_id,labels,due_date,created_at,updated_at,resolved_at,resolution_id,
      start_date,target_start,target_end,environment,epic_name,epic_color,epic_status,flagged,votes_count,watchers_count,
      security_level_id,description_doc,checklist_progress,checklist_due,checklist_due_dates,
      attachment_count,worklog_original,worklog_remaining,worklog_spent,team_id,story_points,
      external_link_count,linked_page_count,linked_design_count)
    SELECT CASE n WHEN 4 THEN $5::uuid WHEN 8 THEN $6::uuid ELSE
      CASE WHEN $11::timestamptz IS NULL THEN gen_random_uuid() ELSE md5('FLEET-'||n)::uuid END END,
      $1,n,t.id,s.id,r.id,
      CASE WHEN n%4=1 THEN 'Смена: ' ELSE '' END ||
        (ARRAY['Сверить данные курьеров после импорта из терминала',
          'Поправить отображение времени в истории перемещений','Уточнить порядок выдачи крупногабаритных заказов',
          'Собрать сводку по загрузке, возвратам и времени разгрузки'])[(n%7)%4+1] || ' · ' || n,
      CASE WHEN n%4=0 THEN '' ELSE repeat('Проверить накладную и сохранить номер маршрута. ',3+n%8)
        || CASE WHEN n%4=1 THEN E'\n☐ Сверить пломбы@…2025-10-06' ELSE E'\n☑ Сверить пломбы@…2025-10-06' END END,
      CASE WHEN n%4=1 THEN $2::uuid ELSE $3::uuid END,
      CASE WHEN n%4=1 THEN $2::uuid WHEN n%4 IN (2,3) THEN $3::uuid END,
      CASE WHEN n%4=1 THEN $5::uuid WHEN n%4 IN (2,3) THEN $6::uuid END,
      CASE WHEN n%4=1 THEN ARRAY['доставка','срочно'] WHEN n%4 IN (2,3) THEN ARRAY['склад'] ELSE '{}' END,
      CASE WHEN n%5<>0 THEN coalesce($11::timestamptz::date,current_date)+(n%90)-30 END,
      coalesce($11::timestamptz,statement_timestamp())-(n%180)*interval '1 day',
      coalesce($11::timestamptz,statement_timestamp())-(n%180)*interval '1 day',
      CASE WHEN s.category='done' THEN coalesce($11::timestamptz,statement_timestamp())-(n%180)*interval '1 day' END,
      CASE n%3 WHEN 2 THEN (SELECT id FROM resolutions WHERE legacy_key='done')
        WHEN 1 THEN (SELECT id FROM resolutions WHERE legacy_key='duplicate') END,
      CASE WHEN n%4<>0 THEN date '2025-10-06'+(n%4)-1 END,
      CASE WHEN $12::boolean AND n%4<>0 THEN date '2025-10-05'+n%60 END,
      CASE WHEN $12::boolean AND n%4<>0 THEN date '2025-10-10'+n%60 END,
      CASE WHEN n%4=1 THEN 'Холодильное хранилище' WHEN n%4<>0 THEN 'Крытый терминал' END,
      CASE WHEN n%4=1 THEN 'Доставка медикаментов' WHEN n%4<>0 THEN 'Возврат оборудования' END,
      CASE WHEN n%4=1 THEN '#134678' WHEN n%4<>0 THEN '#671345' END,
      CASE WHEN n%4=1 THEN 'in_progress' WHEN n%4<>0 THEN 'todo' END,
      n%4=1,(n%4=1)::int,(n%4=1)::int,
      CASE WHEN n%4=1 THEN $7::uuid WHEN n%4<>0 THEN $8::uuid END,
      CASE WHEN n%4<>0 THEN jsonb_build_object('type','doc','version',1,'content',jsonb_build_array(
        jsonb_build_object('type','paragraph','content',jsonb_build_array(jsonb_build_object(
          'type','text','text',repeat('Проверить накладную и сохранить номер маршрута. ',3+n%8)))),
        jsonb_build_object('type','taskList','content',jsonb_build_array(jsonb_build_object(
          'type','taskItem','attrs',jsonb_build_object('localId','seals','state',CASE WHEN n%4=1 THEN 'TODO' ELSE 'DONE' END),
          'content',jsonb_build_array(jsonb_build_object('type','text','text','Сверить пломбы'),
            jsonb_build_object('type','mention','attrs',jsonb_build_object('id',$2::uuid)),
            jsonb_build_object('type','date','attrs',jsonb_build_object('timestamp','1759708800000')))))))) END,
      CASE WHEN n%4=1 THEN 0 WHEN n%4<>0 THEN 100 END,
      CASE WHEN n%4=1 THEN date '2025-10-06' END,
      CASE WHEN n%4=1 THEN ARRAY[date '2025-10-06'] END,
      (n%4<>0)::int,
      CASE WHEN n%4=1 THEN 7200 WHEN n%4<>0 THEN 10800 END,
      CASE WHEN n%4=1 THEN 3600 WHEN n%4<>0 THEN 8100 END,
      CASE WHEN n%4=1 THEN 3600 WHEN n%4<>0 THEN 2700 END,
      CASE WHEN n%4=1 THEN ($9::uuid[])[1] WHEN n%4 IN (2,3) THEN ($9::uuid[])[2] END,
      CASE WHEN n%4=1 THEN 3.5 WHEN n%4<>0 THEN 8.25 END,
      ($12::boolean AND n%4<>0)::int,($12::boolean AND n%4=2)::int,($12::boolean AND n%4=3)::int
    FROM unnest($4::int[]) n
    JOIN issue_types t ON t.project_id=$1 AND t.position=CASE WHEN $10::boolean AND n%3=0 THEN 5 ELSE 2+n%3 END
    JOIN issue_statuses s ON s.project_id=$1 AND s.position=1+n%3
    JOIN issue_priorities r ON r.position=1+n%5`;
  const client = await pool.connect();
  try {
    await client.query("SET transaction_timeout='15min'");
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_seqscan=off');
    // These standard issues have no sprint. Their sprint history is seeded below.
    // Looking up each issue's empty sprint membership dominates a bulk import with stale statistics.
    const subtask = await client.query('SELECT FROM issue_types WHERE project_id=$1 AND position BETWEEN 2 AND 4 AND subtask',[project]);
    assert.equal(subtask.rowCount,0);
    await client.query('ALTER TABLE issues DISABLE TRIGGER record_board_sprint_membership');
    const insert = async (numbers: number[]) => {
      const result = await client.query(sql, [project, owner, second, numbers, ...parentIds, ...levels, teamIds, subtasks, fixtureClock ?? null, addedFields]);
      assert.equal(result.rowCount, numbers.length);
    };
    await insert([4, 8]);
    const size = 4_000;
    for (let start = 1; start <= issueCount; start += size) {
      const numbers = Array.from({length: size}, (_, index) => start + index)
        .filter(number => number <= issueCount && number !== 4 && number !== 8);
      await insert(numbers);
    }
    // Sixteen timed subtasks contribute to each of 250 distinct parents with no
    // personal estimate. Their original parent and type were FLEET-8 and Баг.
    const children = await client.query(`
      WITH hierarchy AS MATERIALIZED (
        SELECT child.id,parent.id AS parent_id FROM generate_series(1,$2::int) n
        JOIN issues child ON child.project_id=$1 AND child.number=2+48*n
        JOIN issues parent ON parent.project_id=$1 AND parent.number=52+48*((n-1)/$3::int)
      )
      UPDATE issues i SET type_id=(SELECT id FROM issue_types WHERE project_id=$1 AND subtask),
        parent_id=h.parent_id FROM hierarchy h WHERE i.id=h.id`,
      [project,trackedParents*subtasksPerParent,subtasksPerParent]);
    assert.equal(children.rowCount,trackedParents*subtasksPerParent);
    const totals = await client.query('SELECT count(*)::int AS parents FROM worklog_subtask_totals WHERE child_count=$1::bigint AND spent_seconds=$1::bigint*2700',
      [subtasksPerParent]);
    assert.equal(totals.rows[0]!.parents,trackedParents);
    await client.query('ALTER TABLE issues ENABLE TRIGGER record_board_sprint_membership');
    await client.query('COMMIT');
  } finally { client.release(true); }
  await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1', [project, issueCount]);
  await pool.query(
    `INSERT INTO issue_comments(issue_id,author_id,body)
       SELECT id,$2,'Диспетчерская сверила путевой лист и время приёмки.'
       FROM issues WHERE project_id=$1 AND number%4=1`, [project, owner],
  );
}

async function seedTrackedFields(pool: Pool, project: string, owner: string, second: string) {
  const client = await pool.connect();
  try {
    await client.query("SET transaction_timeout='15min'");
    await client.query('BEGIN');
    // The import above wrote the counters with each issue. Fill their source rows
    // without updating the same 150k wide issue rows another three times.
    const sources = [
      ['issue_attachments', 'issue_attachment_count_added', `INSERT INTO issue_attachments
        (id,issue_id,author_id,name,content_type,size,preview)
        SELECT gen_random_uuid(),id,$2,'Накладная-'||number||'.pdf','application/pdf',48326,false
        FROM issues WHERE project_id=$1 AND attachment_count>0`, [project,owner]],
      ['worklog_entries', 'worklog_issue_spent_insert', `INSERT INTO worklog_entries
        (issue_id,author_id,seconds,started_at,comment)
        SELECT id,CASE WHEN number%4=1 THEN $2::uuid ELSE $3::uuid END,worklog_spent,
          CASE WHEN number%4=1 THEN timestamptz '2025-10-06 12:00Z' ELSE timestamptz '2025-10-07 12:00Z' END,
          CASE WHEN number%4=1 THEN 'Проверил пломбу на воротах' ELSE 'Загрузил поддоны' END
        FROM issues WHERE project_id=$1 AND worklog_spent IS NOT NULL`, [project,owner,second]],
      ['worklog_estimates', 'worklog_issue_estimates_insert', `INSERT INTO worklog_estimates
        SELECT id,worklog_original,worklog_remaining FROM issues WHERE project_id=$1 AND worklog_original IS NOT NULL`, [project]],
    ] as const;
    for (const [table, trigger, sql, values] of sources) {
      await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      const inserted = await client.query(sql,[...values]);
      assert.equal(inserted.rowCount,150_000,table);
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
    const items = await client.query(`INSERT INTO issue_checklist_items(issue_id,local_id,position,done,text,assignee_ids,due_date)
      SELECT id,'seals',0,checklist_progress=100,'Сверить пломбы@…2025-10-06',ARRAY[$2::uuid],date '2025-10-06'
      FROM issues WHERE project_id=$1 AND checklist_progress IS NOT NULL`, [project,owner]);
    assert.equal(items.rowCount,150_000);
    await client.query('COMMIT');
  } finally { client.release(true); }
}

async function seedForms(pool:Pool,projectId:string) {
  const {rows:[template]}=await pool.query<{id:string}>(`INSERT INTO form_templates
    (project_id,type_id,name,description,fields,access,enabled,lock_on_submit)
    SELECT project_id,id,'Проверка накладной','Проверка документов при приёмке','[]','limited',true,false
    FROM issue_types WHERE project_id=$1 AND is_default RETURNING id`,[projectId]);
  let inserted=0;
  for (let offset=0;offset<issueCount;offset+=10_000) {
    const result=await pool.query(`INSERT INTO issue_forms (issue_id,template_id,name,description,fields,status,lock_on_submit)
      SELECT i.id,$2,'Проверка накладной','Отметьте результаты проверки','[]',states.status,false
      FROM issues i CROSS JOIN (VALUES ('open'),('submitted'),('locked')) states(status)
      CROSS JOIN LATERAL generate_series(1,least(i.number%4,2)) copies(n)
      WHERE i.project_id=$1 AND i.number>$3 AND i.number<=$3+10000
        AND (i.number%4<>3 OR states.status='locked')`,[projectId,template!.id,offset]);
    inserted+=result.rowCount??0;
  }
  assert.equal(inserted,550_000);
}

async function seedSelectedFields(pool: Pool, project: string, owner: string, second: string) {
  await pool.query('UPDATE users SET active=false WHERE id=$1', [second]);
  await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
    SELECT i.id,$2,'statusId',to_jsonb(previous.id),to_jsonb(i.status_id),statement_timestamp()
    FROM issues i JOIN issue_statuses previous ON previous.project_id=i.project_id AND previous.category='todo'
    WHERE i.project_id=$1 AND i.number%3=1`, [project,owner]);
  await pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
    SELECT least(i.id,anchor.id),greatest(i.id,anchor.id),'relates'
    FROM issues i CROSS JOIN (SELECT id FROM issues WHERE project_id=$1 AND number=2) anchor
    WHERE i.project_id=$1 AND i.number%4=1`, [project]);
}

async function seedParticipation(pool: Pool, projectId: string, userId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The bulk fixture inserts the counters with the original issues. Avoid
    // rewriting those rows during seeding and leave the runtime triggers active.
    for (const [table, triggers] of [
      ['issue_votes', ['issue_votes_count']],
      ['issue_watchers', ['issue_watchers_count', 'issue_watchers_count_insert']],
    ] as const) {
      for (const trigger of triggers) await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      const inserted = await client.query(
        `INSERT INTO ${table}(issue_id,user_id) SELECT id,$2 FROM issues WHERE project_id=$1 AND number%4=1`,
        [projectId, userId],
      );
      assert.equal(inserted.rowCount, issueCount / 4);
      for (const trigger of triggers) await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    }
    await client.query('COMMIT');
  } finally {
    // Discard the session on error so PostgreSQL rolls back all fixture changes.
    client.release(true);
  }
}

async function seedNewExtensions(pool: Pool, project: string, owner: string) {
  await seedGrowingBuilds(pool,project,owner,issueCount/4);
  const meetings = await pool.query(`
    INSERT INTO incident_zoom_meetings(id,issue_id,project_id,actor_id,request_id,topic,starts_at,confirmed_at,
      duration,state,remote_id,join_url)
    SELECT gen_random_uuid(),i.id,i.project_id,$2,gen_random_uuid(),'Сверка отправления '||i.number,
      v.start_time,v.start_time,15+(i.number%9)*5,'scheduled',
      (22000000000+i.number)::text,'https://zoom.us/j/'||(22000000000+i.number)::text
    FROM issues i CROSS JOIN LATERAL (
      SELECT timestamptz '2030-10-01 06:00:00+00'+(i.number%160)*interval '1 day'+(i.number%111)*interval '5 minutes'
        AS start_time
    ) v WHERE i.project_id=$1 AND i.number%4<>0`, [project, owner]);
  assert.equal(meetings.rowCount, 150_000);
}

async function seedExtensions(pool: Pool, project: string, owner: string, includeNewFields: boolean) {
  if (includeNewFields) await seedNewExtensions(pool, project, owner);
  const sprint = await pool.query<{id: string}>(
    `INSERT INTO board_sprints(project_id,board_id,name,status,started_at,completed_at)
     SELECT $1,b.id,s.name,'completed',now()-interval '30 days',now()-interval '20 days'
     FROM boards b CROSS JOIN (VALUES ('Рейсы октября'),('Рейсы ноября')) s(name)
     WHERE b.project_id=$1 RETURNING id`, [project],
  );
  await pool.query(
    `INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,left_at,exit_outcome,done_at_exit)
      SELECT CASE WHEN number%4=1 THEN $2::uuid ELSE $3::uuid END,id,
        now()-interval '30 days',now()-interval '20 days','carried_over',false
      FROM issues WHERE project_id=$1 AND number%4<>0`,
    [project, ...sprint.rows.map(({id}) => id)],
  );
  const components = await pool.query<{id: string}>(
    `INSERT INTO project_components(project_id,name,lead_id)
      VALUES($1,'Контроль склада',$2),($1,'Обработка возврата',$2) RETURNING id`, [project, owner],
  );
  await pool.query(
    `INSERT INTO issue_components(project_id,issue_id,component_id)
      SELECT $1,id,CASE WHEN number%4=1 THEN $2::uuid ELSE $3::uuid END
      FROM issues WHERE project_id=$1 AND number%4<>0`,
    [project, ...components.rows.map(({id}) => id)],
  );
  await pool.query(
    `WITH connection AS (
        INSERT INTO vcs_connections(name,provider,base_url)
          VALUES('Репозиторий автопарка','gitlab','http://git.example.test') RETURNING id
      ), repository AS (
        INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
          SELECT id,'10','fleet','warehouse/fleet','http://git.example.test/warehouse/fleet' FROM connection RETURNING id
      ), items AS (
        INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at,status,reviewers)
          SELECT id,v.kind,v.external,v.title,'http://git.example.test/warehouse/fleet/'||v.external,now(),v.status,v.reviewers::jsonb
          FROM repository CROSS JOIN (VALUES ('commit','42','Обработка накладной',NULL,'[]'),
            ('branch','manifest','Ветка перевозок',NULL,'[]'),
            ('request','73','Сводка отгрузки','open','["Инспектор Накладных"]'),
            ('request','74','Шаблон отчёта','merged','[]'),
            ('request','75','Устаревший отчёт','declined','[]')) v(kind,external,title,status,reviewers)
          WHERE $2::boolean OR v.external NOT IN ('manifest','75')
          RETURNING id,kind,status
      )
      INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
        SELECT i.id,v.id,v.kind,$1 FROM issues i CROSS JOIN items v WHERE i.project_id=$1
          AND (i.number%4=1 OR (i.number%4=2 AND v.status='merged'))`, [project, includeNewFields],
  );
  await pool.query(`
    WITH received AS (
      INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,
        revision,last_updated,status,environment_type,item)
      SELECT $1,$2,'generic','shipments',batch::text,kind,1,now(),status,environment_type,
        jsonb_build_object('kind',kind,'displayName','Проверка маршрута '||batch,'environment',jsonb_build_object('name','Production'))
      FROM generate_series(0,999) AS batch
      CROSS JOIN (VALUES ('deployment','successful','production'),
        ('flag',NULL,NULL),('vulnerability','open',NULL)) source(kind,status,environment_type)
      RETURNING id,external_id
    )
    INSERT INTO devops_issue_links(record_id,issue_id)
    SELECT r.id,i.id FROM received r JOIN issues i ON (i.number-1)/200=r.external_id::int
    WHERE i.project_id=$1 AND i.number%4=1
  `,[project,owner]);
}

async function seedLinks(pool: Pool, project: string) {
  const links = await pool.query(
    `INSERT INTO issue_links(source_id,target_id,kind)
      SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+1
      WHERE a.project_id=$1 AND a.number%4=1`, [project],
  );
  assert.equal(links.rowCount, issueCount / 4);
}

async function seedExternalLinks(pool: Pool, project: string) {
  const client = await pool.connect();
  try {
    await client.query("SET transaction_timeout='15min'");
    await client.query('BEGIN');
    await client.query('ALTER TABLE issue_remote_links DISABLE TRIGGER links_issue_counts');
    const added = await client.query(`INSERT INTO issue_remote_links(issue_id,global_id,data,kind,display)
      SELECT id,url,jsonb_build_object('object',jsonb_build_object('url',url,'title','Согласование маршрута перевозки № ' || number)),
        kind,'card'
      FROM (SELECT id,number,CASE number%4 WHEN 1 THEN 'link' WHEN 2 THEN 'page' ELSE 'design' END AS kind,
          CASE number%4 WHEN 1 THEN 'https://operations.example.test/routes/'
            WHEN 2 THEN 'https://wiki.example.test/dispatch/' ELSE 'https://www.figma.com/design/Ab12Cd34Ef/Ship?node-id=1-' END || number AS url
        FROM issues WHERE project_id=$1 AND number%4<>0) seeded`, [project]);
    assert.equal(added.rowCount, issueCount * 3 / 4);
    await client.query('ALTER TABLE issue_remote_links ENABLE TRIGGER links_issue_counts');
    await client.query('COMMIT');
  } finally {
    client.release(true);
  }
}

export const registryDataset = {
  name: 'tqlregistry',
  sources: [__filename, require.resolve('./devops-growth-fixture'), resolve(__dirname, '../src/modules/customfields/registry.ts'), ...perfSources],
  build: seedRegistry,
};

// Keep the workload used to record the historical buffer limits. The forms
// seed rewrites 150,000 issues, adding heap pages absent from that comparison.
export const registryBufferDataset = {
  ...registryDataset,
  name: 'tqlregistrybuffers',
  build: (pool: Pool) => seedRegistry(pool, false, undefined, false),
};

export function seedReviewRegistry(pool: Pool, fixtureClock: string) {
  return seedRegistry(pool, false, fixtureClock, false);
}

export const selectedFieldsDataset = {
  ...registryDataset,
  name: 'queryselectedfields',
  build: (pool: Pool) => seedRegistry(pool, true),
};

export async function registryViewer(pool: Pool, reader: string, spreadViews = true) {
  const project = await perfProject(pool, 'FLEET');
  await pool.query(
    "INSERT INTO project_members(project_id,user_id,role) SELECT id,$1,'viewer' FROM projects WHERE key IN ('FLEET','DEPOT')",
    [reader],
  );
  await pool.query(`INSERT INTO query_issue_views(user_id,issue_id,viewed_at)
    SELECT $1,id,'2025-10-10T12:00Z'::timestamptz + CASE WHEN $3 THEN number * interval '1 second' ELSE interval '0' END
    FROM issues WHERE project_id=$2 AND number<=50000`, [reader, project.id, spreadViews]);
  await pool.query(`UPDATE sessions SET previous_login_at=statement_timestamp()-interval '1 year' WHERE user_id=$1`, [reader]);
  return project;
}

export async function fieldFixture(pool: Pool, reader: string) {
  const project = await registryViewer(pool, reader);
  await pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='devops.security'");
  const {rows} = await pool.query<{id: string; kind: CustomFieldKind; name: string}>(
    'SELECT id,kind,name FROM customfield_definitions WHERE owner_project_id=$1 ORDER BY kind', [project.id],
  );
  assert.deepEqual(rows.map(({kind}) => kind), [...customFieldKindSchema.options].sort());
  for (const {kind, name} of rows) assert.equal(name, customNames[kind]);
  return rows;
}
