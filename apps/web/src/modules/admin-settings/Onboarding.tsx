import {useEffect, useState} from 'react';
import type {OnboardingAssignment, SiteOnboardingPrompt} from '@taskcup/shared';
import {command, RequestError} from '../../client';
import {useResource, useTask} from '../../ui/hooks';
import {WelcomeDialog} from './WelcomeDialog';

const legacyPath = '/profile/site-onboarding';
const assignmentPath = '/profile/custom-onboarding';

export function SiteOnboarding({active}: {active: boolean}) {
  const {data, error, refresh} = useResource<OnboardingAssignment>(active ? assignmentPath : null);
  if (!active) return null;
  if (data?.steps?.length) return <AssignedWelcome key={data.id + ':' + data.revision} assignment={data} refresh={refresh}/>;
  if (data === null || error) return <LegacyWelcome />;
  return null;
}

function AssignedWelcome({assignment, refresh}: {assignment: NonNullable<OnboardingAssignment>; refresh: () => void}) {
  const {id,revision,steps:[first,...rest]} = assignment;
  const path = assignmentPath + '/' + id;
  const task = useTask();
  const [closed,setClosed] = useState(false);
  useEffect(() => {
    // Finishing also records a start, so a failed background receipt can be retried at completion.
    void command(path,'PUT',{revision,status:'started'}).catch(() => {});
  }, [path,revision]);
  if (!first || closed) return null;
  function record(status: 'completed' | 'skipped') {
    if (task.busy) return;
    void task.run(async () => {
      try {
        await command(path,'PUT',{revision,status});
        setClosed(true);
      } catch (error) {
        if (!(error instanceof RequestError) || ![404,409].includes(error.status)) throw error;
        refresh();
      }
    });
  }
  return <WelcomeDialog welcome={{...first,steps:rest}} busy={task.busy} error={task.error}
    mediaUrl={asset => '/api'+path+'/assets/'+asset} finish={() => record('completed')} skip={() => record('skipped')}/>;
}

function LegacyWelcome() {
  const {data: prompt, refresh} = useResource<SiteOnboardingPrompt>(legacyPath);
  const [acknowledged, setAcknowledged] = useState(0);
  const task = useTask();
  if (!prompt || prompt.version <= acknowledged) return null;
  function dismiss() {
    if (!prompt || task.busy) return;
    void task.run(async () => {
      try {
        await command(legacyPath, 'PUT', {version: prompt.version});
        setAcknowledged(prompt.version);
      } catch (error) {
        refresh();
        throw error;
      }
    });
  }
  return <WelcomeDialog key={prompt.version} welcome={prompt} busy={task.busy} error={task.error} finish={dismiss}/>;
}
