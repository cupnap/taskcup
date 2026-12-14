import {test} from 'node:test';
import {overviewPlans} from './boards-overview-plan-cases';

test('Scrum overview without counters reads no more buffers than before the counters existed', t => overviewPlans(t, true));
