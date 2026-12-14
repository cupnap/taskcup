import { useId } from 'react';
import { type WorkflowScheme } from '@taskcup/shared';
import { useText } from '../../i18n';

export type Flow = WorkflowScheme['workflows'][number];
export type Status = WorkflowScheme['statuses'][number];

function Drawing({ flow, statuses, narrow }: { flow: Flow; statuses: Status[]; narrow: boolean }) {
  const { t, direction } = useText();
  const marker = useId().replace(/:/g, '');
  const any = flow.transitions.some((e) => !e.from);
  const origin = narrow ? 70 : 20;
  const laneCount = Math.min(8, flow.transitions.filter((e) => e.from).length);
  const laneSize = 10;
  const boxWidth = 164;
  const boxHeight = 52;
  const yStart = any ? 83 : 22;
  const offset = (i: number) =>
    narrow ? { x: origin, y: yStart + i * 74 } : { x: origin + i * 194, y: yStart };
  const width = narrow
    ? origin + boxWidth + 32 + laneSize * laneCount
    : 40 + boxWidth + 194 * (statuses.length - 1);
  const height = narrow ? yStart + (statuses.length - 1) * 74 + 80 : yStart + 80 + laneSize * laneCount;
  const anyX = narrow ? 92 : width / 2;
  const rtl = direction === 'rtl';
  const mirror = (x: number) => rtl ? width - x : x;
  let localEdge = 0;
  return (
    <svg
      className={narrow ? 'wf-vertical' : 'wf-horizontal'}
      role="img"
      aria-label={t('workflow.diagram')}
      viewBox={`0 0 ${width} ${height}`}
      style={{ width, maxWidth: narrow ? '100%' : undefined }}
    >
      <defs>
        <marker
          id={marker}
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
        >
          <path d="M0 0 L8 4 L0 8 z" fill="var(--muted)" />
        </marker>
      </defs>
      <g transform={rtl ? `translate(${width} 0) scale(-1 1)` : undefined}>
        {flow.transitions.map((edge, i) => {
          const target = statuses.findIndex((s) => s.id === edge.to);
          if (target < 0) return null;
          const end = offset(target);
          let path: string;
          if (!edge.from) {
            path = narrow
              ? `M${anyX} 45 V57 H36 V${end.y + 26} H${end.x - 2}`
              : `M${anyX} 45 V61 H${end.x + 82} V${end.y - 2}`;
          } else {
            const source = statuses.findIndex((s) => s.id === edge.from);
            if (source < 0) return null;
            const start = offset(source);
            const lane = 16 + (localEdge++ % 8) * laneSize;
            path = narrow
              ? `M${start.x + boxWidth} ${start.y + 32} h${lane} V${end.y + 20} H${end.x + boxWidth + 2}`
              : `M${start.x + 97} ${start.y + boxHeight} v${lane} H${end.x + 68} V${end.y + boxHeight + 2}`;
          }
          return (
            <path key={i} d={path} className="wf-line" markerEnd={`url(#${marker})`}>
              <title>{edge.name}</title>
            </path>
          );
        })}
      </g>
      {any && (
        <g>
          <rect className="wf-source" x={mirror(anyX) - 72} y={17} width={144} height={28} rx={14} />
          <text className="wf-source-label" textAnchor="middle" x={mirror(anyX)} y={35}>
            {t('workflow.any')}
          </text>
        </g>
      )}
      {statuses.map((status, i) => {
        const { x, y } = offset(i);
        const title = status.displayName ?? status.name;
        const category = t(`workflow.${status.category}`);
        return (
          <g key={status.id} transform={`translate(${mirror(x) - (rtl ? boxWidth : 0)} ${y})`}>
            <title>{title}</title>
            <rect className="wf-node" width={boxWidth} height={boxHeight} rx={6} />
            <circle cx={rtl ? boxWidth - 14 : 14} cy={18} r={4} fill={status.color} />
            {rtl ? (
              <foreignObject className="wf-node-labels" x={8} y={5} width={boxWidth - 33} height={44}>
                <div>
                  <span className="wf-node-title">{title}</span>
                  <span className="wf-node-category">{category}</span>
                </div>
              </foreignObject>
            ) : (
              <>
                <text className="wf-node-title" x={25} y={23}>
                  {title.length > 17 ? t('workflow.shortened', { name: title.slice(0, 16) }) : title}
                </text>
                <text className="wf-node-category" x={25} y={41}>{category}</text>
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}
export function Diagram(props: { flow: Flow; statuses: Status[] }) {
  const { t } = useText();
  return (
    <section className="wf-diagram">
      <h3>{t('workflow.diagram')}</h3>
      <div className="wf-canvas" tabIndex={0}>
        <Drawing {...props} narrow={false} />
        <Drawing {...props} narrow />
      </div>
    </section>
  );
}
