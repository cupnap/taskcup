import {idSchema} from '@taskcup/shared';
import {selectablePerson} from '../../core/selectable-people';
import {
  registerQueryField, registerQueryMembersSource,
  type QueryFieldAudience, type QueryFieldPredicate, type QueryValueRule,
} from '../query';
import {teamDirectoryVisible} from './service';

const equals = ['=', '!=', 'IN', 'NOT IN'] as const;
const numberOperators = [...equals, '>', '>=', '<', '<='] as const;
const hierarchyLevel = 'hierarchy_type.hierarchy_level';
const hierarchyJoin = 'JOIN issue_types hierarchy_type ON hierarchy_type.id=i.type_id';

function hierarchyPredicate({operator,operands,bind,invalid}: QueryFieldPredicate) {
  if (!numberOperators.some(allowed => allowed === operator)) invalid('fieldOperator');
  const values = operands.map(operand => {
    if (operand.args) invalid('fieldFunction',operand);
    if (!/^-?\d{1,9}$/.test(operand.token.text)) invalid('integer',operand);
    return Number(operand.token.text);
  });
  if (operator === 'IN' || operator === 'NOT IN') {
    const match = hierarchyLevel + '=ANY(' + bind(values) + '::int[])';
    return operator === 'IN' ? match : 'NOT (' + match + ')';
  }
  return hierarchyLevel + (operator === '!=' ? '<>' : operator) + bind(values[0]) + '::int';
}

registerQueryField('hierarchyLevel', {
  kind:'number',
  expression:hierarchyLevel,
  join:hierarchyJoin,
  column:{expression:hierarchyLevel,join:hierarchyJoin},
  operators:numberOperators,
  predicate:hierarchyPredicate,
  suggestions:`SELECT level::text AS value,level::text || ' · ' || name AS label FROM issue_hierarchy_levels`,
});

const teamOperators = [...equals, 'IS EMPTY', 'IS NOT EMPTY'] as const;
const teamAction = 'teams.view';
const teamName = 'search_team.name';
const teamJoin = 'LEFT JOIN teams search_team ON search_team.id=i.team_id AND search_team.archived_at IS NULL';
const canSeeTeams = (audience: QueryFieldAudience) => !audience.guest && audience.canRead(teamAction);

const active = 'teams choice WHERE choice.archived_at IS NULL';
const teamById = (value: string) => 'choice.id=' + value + '::uuid';
const teamByName = (value: string) => 'lower(choice.name)=lower(' + value + '::text)';
const knownId: QueryValueRule = {matches: value => 'SELECT 1 FROM teams choice WHERE ' + teamById(value)};
const knownName: QueryValueRule = {matches: value => 'SELECT 1 FROM teams choice WHERE ' + teamByName(value)};
const hiddenTeam: QueryValueRule = {matches: () => 'SELECT 1 WHERE FALSE'};

type Operand = QueryFieldPredicate['operands'][number];
function empty(operand?: Operand) {
  return operand?.token.kind === 'word' && !operand.args && operand.token.text.toUpperCase() === 'EMPTY';
}

function teamPredicate(context: QueryFieldPredicate) {
  const {operator,operands,bind,invalid,checkValue,negated} = context;
  if (!teamOperators.some(allowed => allowed === operator)) invalid('fieldOperator');
  const visible = canSeeTeams(context);
  const present = visible ? 'i.team_id IS NOT NULL' : 'FALSE';
  const emptyComparison = (operator === '=' || operator === '!=') && empty(operands[0]);
  if (operator === 'IS EMPTY' || operator === 'IS NOT EMPTY' || emptyComparison)
    return operator === 'IS EMPTY' || operator === '=' ? 'NOT (' + present + ')' : present;

  const matches = operands.map(operand => {
    if (operand.args) invalid('fieldFunction',operand);
    if (empty(operand)) invalid('fieldOperator',operand);
    const uuid = idSchema.safeParse(operand.token.text).success;
    checkValue(operand,visible ? (uuid ? knownId : knownName) : hiddenTeam);
    return visible ? (uuid ? teamById : teamByName)(bind(operand.token.text)) : '';
  });
  if (!visible) return 'NULL::boolean';
  const selected = `i.team_id=ANY(ARRAY(SELECT choice.id FROM teams choice WHERE ${matches.join(' OR ')}))`;
  if (operator === '!=' || operator === 'NOT IN')
    return `(CASE WHEN ${present} THEN NOT (${selected}) END)`;
  if (negated) return `(CASE WHEN ${present} THEN ${selected} END)`;
  return selected;
}

registerQueryField('team', {
  kind:'string',
  expression:teamName,
  audienceAction:teamAction,
  column:{
    expression: (_projects,{audience}) => canSeeTeams(audience) ? teamName : 'NULL::text',
    join: audience => canSeeTeams(audience) ? teamJoin : undefined,
  },
  sort: (_projects,{addJoin,audience}) => {
    if (!canSeeTeams(audience)) return 'NULL::text';
    addJoin(teamJoin);
    return 'lower(' + teamName + ')';
  },
  operators:teamOperators,
  predicate:teamPredicate,
  countPageMatches:true,
  compactRows:true,
  suggestions: (_projects,{audience}) => canSeeTeams(audience)
    ? `SELECT choice.id::text AS value,choice.name AS label FROM ${active}`
    : 'SELECT NULL::text AS value,NULL::text AS label WHERE FALSE',
});

registerQueryMembersSource((reference,context) => {
  const id = /^id:\s*(\S+)$/i.exec(reference)?.[1];
  if (!canSeeTeams(context) || !id || !idSchema.safeParse(id).success) return undefined;
  return `SELECT m.user_id FROM team_members m JOIN teams t ON t.id=m.team_id JOIN users u ON u.id=m.user_id
    WHERE m.team_id=${context.bind(id)}::uuid AND t.archived_at IS NULL
      AND ${selectablePerson('u')} AND ${teamDirectoryVisible('u.id')}`;
});
