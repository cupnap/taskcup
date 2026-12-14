'use strict';

// Compatibility views depend on the complete schema, even when their package's migration
// range predates another package that expanded the same view.
const afterSchema = file => Number(file.endsWith('_after_schema.sql'));

/** @param {string} left @param {string} right */
function compareMigrations(left, right) {
  const name = path => path.split('/').at(-1);
  return afterSchema(left) - afterSchema(right) || name(left).localeCompare(name(right));
}

module.exports = {compareMigrations};
