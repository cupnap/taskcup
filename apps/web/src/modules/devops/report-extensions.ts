import { CycleTimeReport, DeploymentFrequencyReport } from './Reports';

export default [
  {kind:'cycleTime',label:'devops.cycleTime', Component:CycleTimeReport, projectScoped:true, permission:'vcs.view'},
  {kind:'deploymentFrequency',label:'devops.deploymentFrequency', Component:DeploymentFrequencyReport, projectScoped:true, permission:'vcs.view'},
] as const;
