import {useId, type ReactNode, type Ref} from 'react';
import {Link} from 'react-router-dom';
import type {ImportJob, ImportPreview, ImportSourceMatches} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';

const entities = ['projects','users','components','versions','links','comments','worklogs'] as const;

const sourceActions = ['create','update','skip'] as const;

export function ImportReport({report, downloadPath, headingRef, Heading, importing, sourceWarnings, sourcePlan,
  matchAction='create', chooseMatchAction, matchDisabled, children}: {
  report: ImportPreview; downloadPath: string; headingRef: Ref<HTMLHeadingElement>; Heading: 'h2'|'h3';
  sourceWarnings?: ImportJob['sourceWarnings'];
  sourcePlan?: ImportJob['sourcePlan'];
  matchAction?: ImportSourceMatches;
  chooseMatchAction?: (action:ImportSourceMatches) => void;
  matchDisabled?: boolean;
  importing?: boolean; children?: ReactNode;
}) {
  const {t, number} = useText();
  const heading = useId();
  return <section className="panel import-card import-report" aria-labelledby={heading}>
    <div className="import-progress-heading">
      <Heading id={heading} tabIndex={-1} ref={headingRef}>{t(importing ? 'import.importReport' : 'import.results')}</Heading>
      <a className="btn" href={`/api${downloadPath}`} download="taskcup-import-report.json">
        <Icon name="download" />{t('import.downloadReport')}
      </a>
    </div>
    <dl className="import-stats">
      <div><dt>{t('import.records')}</dt><dd>{number(report.total)}</dd></div>
      <div><dt>{t('import.validRecords')}</dt><dd>{number(report.valid ?? 0)}</dd></div>
      <div><dt>{t('import.problems')}</dt><dd>{number(report.problemCount)}</dd></div>
    </dl>
    {!!sourcePlan?.possible && chooseMatchAction && <Field label={t('import.sourceMatchChoice')} hint="import.sourceMatchHint">
      <select value={matchAction} disabled={matchDisabled} onChange={event => {
        const action = sourceActions.find(candidate => candidate === event.currentTarget.value);
        if (action) chooseMatchAction(action);
      }}>
        {sourceActions.map(action => <option key={action} value={action}>{t(`import.sourceAction.${action}`)}</option>)}
      </select>
    </Field>}
    {sourcePlan && !!(sourcePlan.update || sourcePlan.skip || sourcePlan.possible) &&
      <dl className="import-stats" aria-live="polite" aria-atomic="true">
      <div><dt>{t('import.sourceCreateCount')}</dt><dd>{number(sourcePlan.create - (matchAction === 'create' ? 0 : sourcePlan.possible))}</dd></div>
      <div><dt>{t('import.sourceUpdateCount')}</dt><dd>{number(sourcePlan.update + (matchAction === 'update' ? sourcePlan.possible : 0))}</dd></div>
      <div><dt>{t('import.sourceSkipCount')}</dt><dd>{number(sourcePlan.skip + (matchAction === 'skip' ? sourcePlan.possible : 0))}</dd></div>
    </dl>}
    {!!sourceWarnings?.length && <div className="import-source-warnings">
      <ul>{sourceWarnings.map(({row,issueKey,kind}) => <li key={`${row}:${issueKey}`}>
        {t(kind === 'possible' ? 'import.sourcePossibleRow' : kind === 'update' ? 'import.sourceUpdateRow' : 'import.sourceWarningRow',
          {row:number(row)})} <Link to={issuePage(issueKey)}>{issueKey}</Link>
      </li>)}</ul>
    </div>}
    {entities.some(entity => report.entities[entity] > 0) && <dl className="import-entities">
      {entities.filter(entity => report.entities[entity] > 0).map(entity => <div key={entity}>
        <dt>{t(`import.entity.${entity}`)}</dt><dd>{number(report.entities[entity])}</dd>
      </div>)}
    </dl>}
    {report.problems.length ? <>
      <div className="table-panel import-issues-table">
        <table aria-label={t('import.problems')}>
          <thead><tr>
            <th scope="col">{t('import.record')}</th>
            <th scope="col">{t('import.field')}</th>
            <th scope="col">{t('import.problem')}</th>
          </tr></thead>
          <tbody>{report.problems.map((problem,index) => <tr key={index}>
            <td><span className="import-mobile-label" aria-hidden="true">{t('import.record')}</span>
              <span>{number(problem.row)}{problem.section && <small>{t(`import.entity.${problem.section}`)}</small>}</span></td>
            <td><span className="import-mobile-label" aria-hidden="true">{t('import.field')}</span>
              <span>{problem.field ? t(`import.field.${problem.field}`) : t('import.noField')}</span></td>
            <td><span className="import-mobile-label" aria-hidden="true">{t('import.problem')}</span>
              <span>{t(`import.problem.${problem.code}`)}</span></td>
          </tr>)}</tbody>
        </table>
      </div>
      {report.problems.length < report.problemCount && <p className="muted">{t('import.limitedProblems',{
        count:number(report.problems.length),total:number(report.problemCount),
      })}</p>}
    </> : <p className="muted">{t(report.total || entities.some(entity => report.entities[entity]) ? 'import.noProblems' : 'import.noRecords')}</p>}
    {children}
  </section>;
}
