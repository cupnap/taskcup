'use strict';

// Validate the entire file before taking locks. Every operation must tolerate
// replay after a session closes without recording the migration.
/** @param {string} sql @param {string} file */
function concurrentIndexSteps(sql, file) {
  const statements = sql.trim().split(';');
  if (statements.pop() !== '' || !statements.length)
    throw Error('Expected concurrent index operations in ' + file);
  return statements.map(text => {
    const statement = text.trim();
    const index = /^CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS ([a-z][a-z0-9_]*) ON [\s\S]+$/.exec(statement)?.[1];
    const drop = /^DROP INDEX CONCURRENTLY IF EXISTS [a-z][a-z0-9_]*$/.test(statement);
    if (!index && !drop) throw Error('Expected only concurrent index operations in ' + file);
    return {statement, index};
  });
}

module.exports = {concurrentIndexSteps};
