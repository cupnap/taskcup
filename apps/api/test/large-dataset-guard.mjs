const issueLimit = 50_000;
const advice = 'Large datasets are created only by make test-api-scale and make perf. '
  + 'Use a smaller dataset or add the file to docker/api-scale-tests.txt.';

const insertsIssues = /\bINSERT\s+INTO\s+(?:public\.)?issues\b/i;

function requestedRows(sql, values) {
  const series = [...sql.matchAll(/\bgenerate_series\(([^)]*)\)/gi)];
  if (!series.length) return 0;
  const literals = series.flatMap(([, bounds]) => bounds.match(/\b\d[\d_]*\b/g) ?? []).map(text => Number(text.replaceAll('_', '')));
  return Math.max(0, ...literals, ...values.filter(value => typeof value === 'number'));
}

// Counts issues over the whole test file, so a dataset split into portions is stopped as well.
export function guardIssueInserts(Client, limit = issueLimit) {
  const query = Client.prototype.query;
  let inserted = 0;
  const refuse = rows => Error(`This test creates ${rows} issues, the limit is ${limit}. ${advice}`);
  Client.prototype.query = function (config, values, callback) {
    const sql = typeof config === 'string' ? config : config?.text;
    if (typeof sql !== 'string' || typeof config?.submit === 'function' || !insertsIssues.test(sql))
      return query.apply(this, arguments);
    const parameters = Array.isArray(values) ? values : config.values ?? [];
    const expected = inserted + requestedRows(sql, parameters);
    const done = [callback, values].find(argument => typeof argument === 'function');
    if (expected >= limit) {
      const error = refuse(expected);
      if (!done) return Promise.reject(error);
      process.nextTick(done, error);
      return;
    }
    const count = result => {
      inserted += result?.rowCount ?? 0;
      return inserted >= limit ? refuse(inserted) : undefined;
    };
    if (done) {
      return query.call(this, config, parameters, (error, result) => {
        const refusal = error ?? count(result);
        if (refusal) done(refusal);
        else done(null, result);
      });
    }
    return query.apply(this, arguments).then(result => {
      const refusal = count(result);
      if (refusal) throw refusal;
      return result;
    });
  };
}
