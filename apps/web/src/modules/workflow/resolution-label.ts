import type { WorkflowResolutionChoice } from './scheme-api';
import type { useText } from '../../i18n';

const builtInResolutions = {
  done: {name: 'Готово', label: 'workflow.resolution.done'},
  wont_do: {name: 'Не будет сделано', label: 'workflow.resolution.wont_do'},
  duplicate: {name: 'Дубликат', label: 'workflow.resolution.duplicate'},
  cannot_reproduce: {name: 'Не воспроизводится', label: 'workflow.resolution.cannot_reproduce'},
} as const;

export function resolutionLabel(resolution: WorkflowResolutionChoice, t: ReturnType<typeof useText>['t']) {
  const key = resolution.legacyKey;
  const builtIn = key && Object.hasOwn(builtInResolutions, key)
    ? builtInResolutions[key as keyof typeof builtInResolutions]
    : undefined;
  return builtIn && builtIn.name === resolution.name ? t(builtIn.label) : resolution.name;
}
