import {createContext, useContext, useLayoutEffect} from 'react';
import type {Project} from '@taskcup/shared';

export const ShellProject = createContext<(project?: Project) => void>(() => {});

// The project stays in the shell while another section of the same project is loading.
export function useShellProject(id: string | undefined, project: Project | undefined, failed: boolean) {
  const show = useContext(ShellProject);
  useLayoutEffect(() => () => show(undefined), [id, show]);
  useLayoutEffect(() => {
    if (project || failed) show(project);
  }, [failed, project, show]);
}
