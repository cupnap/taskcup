import {renderToStaticMarkup} from 'react-dom/server';
import {expect, it} from 'vitest';
import {Language} from '../../i18n';
import {TriggerFields} from './Trigger';

it('describes the comment privacy warning on each comment trigger without describing unrelated choices', () => {
  const html=renderToStaticMarkup(<Language value="ru"><TriggerFields
    value={{kind:'events',events:['issue.commented']}} change={()=>undefined}
    env={{people:[],project:false,directory:''}}/></Language>);
  const warning=/<small id="([^"]+)">Правила по закрытым комментариям/u.exec(html);
  expect(warning).not.toBeNull();
  const checkboxes=(html.match(/<input type="checkbox"[^>]*\/>[^<]*/g)??[]);
  for (const label of ['Добавлен комментарий','Изменён комментарий','Комментарий удалён']) {
    expect(checkboxes.find(checkbox=>checkbox.endsWith(label))).toContain('aria-describedby="'+warning![1]+'"');
  }
  expect(checkboxes.find(checkbox=>checkbox.endsWith('Задача создана'))).not.toContain('aria-describedby');
});
