import type {RecordProblem} from '../project-source';

// A worker call has 60 s for its source requests, and a call that runs out repeats from the same cursor.
// A page that needs requests per record therefore renders in small groups and stops after half of that time:
// a slow source commits part of the page and resumes after it instead of repeating the whole page forever.
export const recordBudgetMs=30_000;

export async function renderWithinBudget<T,R>(rows:T[],group:number,render:(rows:T[])=>Promise<{items:R[];problems:RecordProblem[]}>,
  budgetMs=recordBudgetMs) {
  const started=Date.now(),items:R[]=[],problems:RecordProblem[]=[];
  let consumed=0;
  while (consumed<rows.length && (consumed===0 || Date.now()-started<budgetMs)) {
    const part=await render(rows.slice(consumed,consumed+group));
    items.push(...part.items);
    problems.push(...part.problems);
    consumed=Math.min(rows.length,consumed+group);
  }
  return {items,problems,consumed};
}
