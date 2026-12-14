import type {WorkflowScheme} from "@taskcup/shared";
import {useText} from "../../i18n";
import {Icon} from "../../ui/icon";
import {Diagram, type Flow} from "./diagram";
import type {WorkflowTypeChoice} from "./scheme-api";

export function WorkflowWorkspace({flow,statuses,workflows,types,editing,choose,edit,create}: {
  flow:Flow; statuses:WorkflowScheme['statuses']; workflows:WorkflowScheme['workflows']; types:WorkflowTypeChoice[];
  editing:boolean; choose:(id:string)=>void; edit:()=>void; create:()=>void;
}) {
  const {t} = useText();
  return (
      <section className="wf-workspace" aria-label={t('workflow.process')}>
        <div className="wf-process">
          <div>
            {workflows.length > 1 ? (
              <select
                aria-label={t('workflow.process')}
                value={flow.id}
                onChange={(e) => choose(e.target.value)}
              >
                {workflows.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.displayName ?? w.name}
                  </option>
                ))}
              </select>
            ) : (
              <h3>{flow.displayName ?? flow.name}</h3>
            )}
            <p>
              {flow.typeIds.length
                ? flow.typeIds.map((id) => types.find((type) => type.id === id)?.name ?? t('workflow.unavailableType')).join(', ')
                : t('workflow.allTypes')}
            </p>
          </div>
          {editing && (
            <div className="wf-actions">
              <button className="btn" onClick={edit}>
                {t('workflow.editFlow')}
              </button>
              <button className="text-btn" onClick={create}>
                <Icon name="plus" />
                {t('workflow.newFlow')}
              </button>
            </div>
          )}
        </div>
        <Diagram flow={flow} statuses={statuses} />
      </section>
  );
}
