import {test} from 'node:test';
import {overviewPlans} from './boards-overview-plan-cases';

test('Scrum overview bounds counter buffers and active-subtask probes on heterogeneous boards', t => overviewPlans(t));
