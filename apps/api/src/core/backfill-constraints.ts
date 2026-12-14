import type {PoolClient} from 'pg';

export type ConstraintBackfill = {
  constraint_relation: number;
  constraint_name: string;
  required_column: string | null;
};

type Target = {
  relation: string;
  constraint: string;
  column: string | null;
  validated: boolean | null;
  required: boolean | null;
  is_proof: boolean | null;
};

async function readTarget(client: PoolClient, job: ConstraintBackfill) {
  const {rows: [target]} = await client.query<Target>(`
    SELECT format('%I.%I',ns.nspname,r.relname) AS relation,
           quote_ident($2) AS constraint,quote_ident($3) AS column,
           c.convalidated AS validated,a.attnotnull AS required,
           CASE WHEN c.contype='c' AND a.attname IS NOT NULL
             THEN pg_get_expr(c.conbin,c.conrelid)=format('(%I IS NOT NULL)',a.attname)
             ELSE false END AS is_proof
    FROM pg_class r
    JOIN pg_namespace ns ON ns.oid=r.relnamespace
    LEFT JOIN pg_constraint c ON c.conrelid=r.oid AND c.conname=$2
    LEFT JOIN pg_attribute a ON a.attrelid=r.oid AND a.attname=$3 AND NOT a.attisdropped
    WHERE r.oid=$1`,
  [job.constraint_relation, job.constraint_name, job.required_column]);
  return target;
}

function nextStage(target?: Target) {
  if (!target || (target.column ? target.required === null : target.validated === null)) return 'missing';
  if (target.required) return 'completed';
  if (target.validated === null) return 'add';
  if (target.column && !target.is_proof) return 'conflicting';
  if (!target.validated) return 'validate';
  return target.column ? 'require' : 'completed';
}

// Each stage commits independently. The catalog is the durable cursor between stages.
export async function finalizeBackfillConstraint(client: PoolClient, job: ConstraintBackfill) {
  const initial = await readTarget(client, job);
  const stage = nextStage(initial);
  if (!initial || stage === 'missing' || stage === 'completed' || stage === 'conflicting') return stage;

  // Allow the lock to queue briefly so regular overlapping writes can drain.
  // Read the catalog again under the lock before changing the named object.
  const validate = stage === 'validate';
  const lock = validate ? 'SHARE UPDATE EXCLUSIVE' : 'ACCESS EXCLUSIVE';
  if (!validate) await client.query("SET LOCAL statement_timeout='300ms'");
  await client.query('LOCK TABLE ' + initial.relation + ' IN ' + lock + ' MODE');
  const target = await readTarget(client, job);
  const next = nextStage(target);
  if (!target || next === 'missing' || next === 'completed' || next === 'conflicting') return next;
  if (stage !== next || initial.relation !== target.relation) return 'advanced';

  const alter = 'ALTER TABLE ' + target.relation;
  if (next === 'add') {
    await client.query(alter + ' ADD CONSTRAINT ' + target.constraint + ' CHECK (' + target.column + ' IS NOT NULL) NOT VALID');
    return 'advanced';
  }
  if (next === 'validate') {
    await client.query(alter + ' VALIDATE CONSTRAINT ' + target.constraint);
    return target.column ? 'advanced' : 'completed';
  }

  // PostgreSQL skips the scan using the validated CHECK still present during SET NOT NULL.
  await client.query(alter + ' ALTER COLUMN ' + target.column + ' SET NOT NULL');
  await client.query(alter + ' DROP CONSTRAINT ' + target.constraint);
  return 'completed';
}
