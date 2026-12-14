import {
  collection,dateOnly,htmlText,list,name,notes,object,person,present,reference,seconds,split,text,timestamp,url,values,
  type Comment,type Row,
} from './fields';

const jsonComment = (comment: Row) => ({
  body:text(comment.body) ?? text(comment.text),
  author:person(comment.user ?? comment.author ?? comment.created_by),
  createdAt:timestamp(comment.created_at ?? comment.createdAt),
});

export function trello(input: unknown): Row[] {
  const board = object(input);
  const members = new Map(list(board.members).map(object).map(member => [reference(member.id),person(member)]));
  const lists = new Map(list(board.lists).map(object).map(list => [reference(list.id),name(list)]));
  const comments = new Map<string,Comment[]>();
  for (const action of list(board.actions).map(object)) {
    if (action.type !== 'commentCard') continue;
    const data = object(action.data);
    const id = reference(object(data.card).id);
    const body = text(data.text);
    if (!id || !body) continue;
    const author = person(action.memberCreator) ?? members.get(reference(action.idMemberCreator));
    const createdAt = timestamp(action.date);
    const entry = {body,...(author && {author}),...(createdAt && {createdAt})};
    const current = comments.get(id);
    if (current) current.push(entry);
    else comments.set(id,[entry]);
  }

  return collection(board.cards).map(item => {
    const card = object(item);
    const sourceId = reference(card.id);
    return present({
      sourceId,title:text(card.name),description:text(card.desc),dueDate:dateOnly(card.due),
      status:lists.get(reference(card.idList)),
      assignee:members.get(reference(list(card.idMembers)[0])) ?? person(list(card.members)[0]),
      labels:values(list(card.labels),label => name(label) ?? text(object(label).color)),
      comments:sourceId ? comments.get(sourceId) : undefined,
      attachments:values(list(card.attachments),attachment => url(object(attachment).url)),
    });
  });
}

export function asana(input: unknown): Row[] {
  const document = object(input);
  return collection(input,document.data,document.tasks).map(item => {
    const task = object(item);
    const section = object(list(task.memberships)[0]).section;
    const comments = list(task.stories).filter(story => object(story).resource_subtype === 'comment_added');
    return present({
      sourceId:reference(task.gid ?? task.id),title:text(task.name),description:text(task.notes),
      parent:reference(object(task.parent).gid ?? object(task.parent).id),assignee:person(task.assignee),
      reporter:person(task.created_by),dueDate:dateOnly(task.due_on ?? task.due_at),
      status:task.completed === true ? 'Completed' : name(section),labels:values(list(task.tags),name),
      comments:notes(comments,jsonComment),
      attachments:values(list(task.attachments),item => url(object(item).download_url ?? object(item).permanent_url)),
    });
  });
}

export function monday(input: unknown): Row[] {
  const document = object(input);
  const data = object(document.data ?? input);
  const boards = Array.isArray(data.boards) ? data.boards.flatMap(board => {
    const value = object(board);
    return list(object(value.items_page).items ?? value.items);
  }) : undefined;
  const rows = collection(input,data.items,object(data.items_page).items,object(data.items_page_by_column_values).items,boards);
  const issues: Row[] = [];
  const work: {value: unknown; parent?: string}[] = rows.map(value => ({value})).reverse();
  while (work.length) {
    const {value,parent} = work.pop()!;
    const item = object(value);
    const sourceId = reference(item.id);
    const columns = list(item.column_values).map(object);
    const column = (type: string) => columns.find(value => value.type === type);
    const columnText = (type: string) => {
      const value = column(type);
      return text(value?.display_value) ?? text(value?.text);
    };
    const people = column('people');
    const updates = notes(list(item.updates),update => ({
      body:text(update.text_body) ?? htmlText(update.body),author:person(update.creator),createdAt:timestamp(update.created_at),
    }));
    issues.push(present({
      sourceId,parent,title:text(item.name),description:columnText('long_text') ?? text(item.description),
      reporter:person(item.creator),assignee:person(list(people?.persons_and_teams)[0]) ?? columnText('people'),
      status:columnText('status'),dueDate:dateOnly(columnText('date')),labels:split(columnText('tags')),
      comments:updates,attachments:values(list(item.assets),asset => url(object(asset).public_url ?? object(asset).url)),
    }));
    const children = list(item.subitems);
    for (let index = children.length - 1; index >= 0; index--) work.push({value:children[index],parent:sourceId});
  }
  return issues;
}

export function clickup(input: unknown): Row[] {
  const document = object(input);
  return collection(input,document.tasks).map(item => {
    const task = object(item);
    return present({
      sourceId:reference(task.id),title:text(task.name),description:text(task.description) ?? text(task.text_content),
      parent:reference(task.parent),status:text(object(task.status).status),priority:text(object(task.priority).priority),
      assignee:person(list(task.assignees)[0]),reporter:person(task.creator),labels:values(list(task.tags),name),
      dueDate:dateOnly(task.due_date),originalEstimate:seconds(task.time_estimate,'milliseconds'),
      comments:notes(list(task.comments),comment => ({...jsonComment({...comment,body:comment.body ?? comment.comment_text}),
        createdAt:timestamp(comment.date)})),
      attachments:values(list(task.attachments),item => url(object(item).url)),
    });
  });
}

export function bugzilla(input: unknown): Row[] {
  return collection(input,object(input).bugs).map(item => {
    const bug = object(item);
    const comments = list(bug.comments).filter(item => object(item).is_private !== true);
    const parsed = notes(comments,comment => ({
      body:text(comment.text),author:person(comment.creator),createdAt:timestamp(comment.creation_time),
    }));
    return present({
      sourceId:reference(bug.id),title:text(bug.summary),description:text(bug.description) ?? parsed.shift()?.body,
      status:text(bug.status),priority:text(bug.priority),reporter:person(bug.creator),assignee:person(bug.assigned_to),
      components:values([bug.component],name),versions:values([bug.version],name),labels:values(list(bug.keywords),name),
      originalEstimate:seconds(bug.estimated_time,'hours'),remainingEstimate:seconds(bug.remaining_time,'hours'),
      links:bugLinks(list(bug.depends_on),list(bug.blocks)),comments:parsed,
      attachments:values(list(bug.attachments).filter(item => object(item).is_private !== true),item => url(object(item).url)),
    });
  });
}

export function bugLinks(dependencies: unknown[], blocks: unknown[]) {
  const links = (entries: unknown[], type: string) => values(entries,reference).map(target => ({target,type}));
  return [...links(dependencies,'blockedBy'),...links(blocks,'blocks')];
}

export function github(input: unknown): Row[] {
  const document = object(input);
  return collection(input,document.issues,document.items).flatMap(item => {
    const issue = object(item);
    if (issue.pull_request) return [];
    // REST returns numeric and node IDs. The node ID is also present in gh exports.
    const sourceId = reference(issue.node_id ?? issue.id) ?? url(issue.url ?? issue.html_url);
    return [present({
      sourceId,title:text(issue.title),description:text(issue.body),status:text(issue.state),
      assignee:person(issue.assignee) ?? person(list(issue.assignees)[0]),reporter:person(issue.user ?? issue.author),
      labels:values(list(issue.labels),name),versions:values([issue.milestone],name),
      comments:notes(list(issue.comments),jsonComment),
    })];
  });
}

export function mantis(input: unknown): Row[] {
  return collection(input,object(input).issues).map(item => {
    const issue = object(item);
    const publicNotes = list(issue.notes).filter(item => name(object(item).view_state) !== 'private');
    return present({
      sourceId:reference(issue.id),title:text(issue.summary),description:text(issue.description),
      reporter:person(issue.reporter),assignee:person(issue.handler),status:name(issue.status),priority:name(issue.priority),
      components:values([issue.category],name),versions:values([issue.fixed_in_version ?? issue.version],name),
      labels:values(list(issue.tags),name),
      comments:notes(publicNotes,note => ({
        body:text(note.text),author:person(note.reporter),createdAt:timestamp(note.created_at),
      })),
      attachments:values(list(issue.attachments),item => url(object(item).url)),
    });
  });
}

const relationNames = new Map([
  ['relates',['relates','relates']],['blocks',['blocks','blockedBy']],['blocked',['blockedBy','blocks']],
  ['duplicates',['duplicates','duplicatedBy']],['duplicated',['duplicatedBy','duplicates']],
  ['copied_to',['clonedBy','clones']],['copied_from',['clones','clonedBy']],
]);

export function redmineLinks(sourceId: string | undefined, relations: unknown[]) {
  return relations.flatMap(item => {
    const relation = object(item);
    const type = relationNames.get(text(relation.relation_type) ?? '');
    const from = reference(relation.issue_id);
    const to = reference(relation.issue_to_id);
    if (!type || !from || !to || !sourceId || (from !== sourceId && to !== sourceId)) return [];
    return [{target:from === sourceId ? to : from,type:type[Number(from !== sourceId)]}];
  });
}

export function redmine(input: unknown): Row[] {
  const document = object(input);
  return collection(input,document.issues,document.issue ? [document.issue] : undefined).map(item => {
    const issue = object(item);
    const sourceId = reference(issue.id);
    return present({
      sourceId,title:text(issue.subject),description:text(issue.description),type:name(issue.tracker),
      status:name(issue.status),priority:name(issue.priority),reporter:person(issue.author),assignee:person(issue.assigned_to),
      parent:reference(object(issue.parent).id),dueDate:dateOnly(issue.due_date),
      originalEstimate:seconds(issue.estimated_hours,'hours'),components:values([issue.category],name),
      versions:values([issue.fixed_version],name),links:redmineLinks(sourceId,list(issue.relations)),
      comments:notes(list(issue.journals).filter(item => object(item).private_notes !== true),journal => ({
        body:text(journal.notes),author:person(journal.user),createdAt:timestamp(journal.created_on),
      })),
      attachments:values(list(issue.attachments),item => url(object(item).content_url)),
    });
  });
}

export function pivotal(input: unknown): Row[] {
  return collection(input,object(input).stories).map(item => {
    const story = object(item);
    return present({
      sourceId:reference(story.id),title:text(story.name),description:text(story.description),type:text(story.story_type),
      status:text(story.current_state),dueDate:dateOnly(story.deadline),assignee:person(list(story.owners)[0]),
      reporter:person(story.requested_by),labels:values(list(story.labels),name),
      storyPoints:typeof story.estimate === 'number' && story.estimate >= 0 ? story.estimate : undefined,
      comments:notes(list(story.comments),comment => ({
        body:text(comment.text),author:person(comment.person),createdAt:timestamp(comment.created_at),
      })),
      attachments:values(list(story.attachments),item => url(object(item).url)),
    });
  });
}

export function fogbugz(input: unknown): Row[] {
  const document = object(input);
  return collection(input,document.cases,object(document.data).cases).map(item => {
    const entry = object(item);
    return present({
      sourceId:reference(entry.ixBug),title:text(entry.sTitle),status:text(entry.sStatus),
      assignee:person(entry.sPersonAssignedTo),reporter:person(entry.sPersonOpenedBy),priority:text(entry.sPriority),
      parent:reference(entry.ixBugParent) === '0' ? undefined : reference(entry.ixBugParent),
      dueDate:dateOnly(entry.dtDue),labels:values(list(entry.tags),name),components:values([entry.sArea],name),
      comments:notes(list(entry.events),event => ({
        body:text(event.s),author:person(event.sPerson),createdAt:timestamp(event.dt),
      })),
    });
  });
}
