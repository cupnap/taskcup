import {renderToStaticMarkup} from 'react-dom/server';
import {expect, it} from 'vitest';
import {IssueTypeBadge} from './common';

it('renders configured work type icons independently of translated and custom labels', () => {
  const type = {id:'type',position:1,epic:false,subtask:false,isDefault:false};
  for (const name of ['داستان','История','Story','ストーリー','Renamed type']) {
    const story = renderToStaticMarkup(<IssueTypeBadge type={{...type,name,icon:'bookmark'}}/>);
    expect(story).toContain('data-type="story"');
    expect(story).toContain('data-icon="bookmark"');
  }
  const custom = renderToStaticMarkup(<IssueTypeBadge type={{...type,name:'Story'}}/>);
  expect(custom).toContain('data-type="task"');
  expect(custom).toContain('data-icon="checkSquare"');
});
