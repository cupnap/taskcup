import {z} from 'zod';

export const planScenarioColorSchema = z.enum(['blue','teal','green','amber','red','violet']);
export type PlanScenarioColor = z.infer<typeof planScenarioColorSchema>;
