import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { CustomFieldDefinition, Issue } from '@taskcup/shared';
import { features } from '../../registry';
import { issueColumns, issueCreateFields } from '../issues/extensions';
import type { IssueFieldExtension } from '../issues/Fields';
import { usePages } from '../../ui/hooks';
import { FieldDecision } from './closed-field';
import { ProjectFields } from './management';

vi.mock('../../ui/hooks', async (load) => ({
  ...await load<typeof import('../../ui/hooks')>(), usePages: vi.fn(),
}));
const fields = import.meta.glob<{default: IssueFieldExtension[]}>('../*/issue-fields.tsx', {eager: true});
const quantity = '36f4823e-88a6-4cc8-812c-a2f2fce2ada7';
const field: CustomFieldDefinition = {
  id: quantity, name: 'Масса груза, кг', kind: 'number', required: true, options: [], description:'', helpText:'', projectIds: [], typeIds: [], ownerProjectId: 'p',
};
beforeEach(() => {
  vi.mocked(usePages).mockImplementation((path) => ({
    items: path?.startsWith('/projects/p/custom-fields?typeId=t') ? [field] : [],
    hasMore: false, busy: false, loaded: true, more: vi.fn(), error: undefined,
  }));
});
it('shows contextual fields and edit controls according to issue permissions', () => {
  const slot = Object.values(fields).flatMap((f) => f.default).find((f) => f.id === 'customFields');
  expect(slot, 'issue details must register contextual custom fields').toBeDefined();
  const {Component} = slot!;
  const issue = {projectId:'p',typeId:'t',actions:[],extensions:{customFields:{[quantity]:0}}} as unknown as Issue;
  const detail = (value: Issue) => renderToStaticMarkup(<Component issue={value} refresh={() => undefined} />);
  expect(detail(issue)).toContain('Масса груза, кг');
  expect(detail(issue)).toContain('>0<');
  expect(detail(issue)).not.toContain('Изменить поле');
  expect(detail({...issue,actions:['issue.edit']})).toContain('Изменить поле «Масса груза, кг»');
});
it('submits typed create values including zero, multiple options, local dates and explicit blanks', () => {
  const spec = issueCreateFields.find((item) => item.id === 'customFields');
  expect(spec, 'create form needs a custom fields contributor').toBeDefined();
  const form = new FormData();
  for (const [key,value] of [
    ['customField.kind.'+quantity,'number'], ['customField.'+quantity,'0'],
    ['customField.kind.routes','multiselect'], ['customField.routes','Восток'], ['customField.routes','Юг'],
    ['customField.kind.date','date'], ['customField.date','2028-02-29'],
    ['customField.kind.empty','text'], ['customField.empty','   '],
    ['title','Согласовать доставку'],
  ]) form.append(key!, value!);
  expect(spec!.read(form)).toEqual({[quantity]:0,routes:['Восток','Юг'],date:'2028-02-29',empty:null});
});
it('exposes an optional issue column and permission-gated management routes', () => {
  expect(issueColumns.find((col) => col.id === 'customFields')?.label).toBe('customfields.fields');
  expect(features.flatMap((f) => f.projectPages ?? []).find((p) => p.path === 'settings/custom-fields')?.permission).toBe('customfields.manage');
  expect(features.flatMap((f) => f.navigation ?? []).find((p) => p.to === '/admin/custom-fields')?.permission).toBe('customfields.global');
});
it('renders current option names for stored IDs in detail', () => {
  const option = {id: '5cb9bae0-c85c-4a9c-986e-f40074138012', name:'Приёмка груза'};
  vi.mocked(usePages).mockImplementation(() => ({
    items:[{...field,kind:'select',options:[option]}], hasMore:false, busy:false, loaded:true, more:vi.fn(), error:undefined,
  }));
  const {Component} = Object.values(fields).flatMap((f) => f.default).find((f) => f.id === 'customFields')!;
  const issue = {projectId:'p',typeId:'t',actions:[],extensions:{customFields:{[quantity]:option.id}}} as unknown as Issue;
  const detail = renderToStaticMarkup(<Component issue={issue} refresh={() => undefined}/>);
  expect(detail).toContain('Приёмка груза');
  expect(detail).not.toContain(option.id);
});
it('leaves an unselected stale user default to the server in the issue creation form', () => {
  const former = 'b4d05bcf-c53d-435d-9607-a54dc04d8637';
  vi.mocked(usePages).mockImplementation((path) => ({
    items:path?.includes('custom-fields') ? [{...field,kind:'user',defaultValue:former}] : [],
    hasMore:false, busy:false, loaded:true, more:vi.fn(), error:undefined,
  }));
  const {Field} = issueCreateFields.find((item) => item.id === 'customFields')!;
  const html = renderToStaticMarkup(<Field project={{id:'p',key:'SHIP',name:'Доставка',description:'',leadId:'l',leadName:'Анна',archived:false,role:'member',actions:[]}}
    options={{types:[],statuses:[],priorities:[]}} typeId="t"/>);
  expect(html).not.toContain(former);
  expect(html).not.toMatch(/<select[^>]*required/);
  expect(html).toMatch(/<input[^>]*type="hidden"[^>]*disabled/);
});

it('serializes cascading choices, checkbox and group picks and false hidden-switch defaults', () => {
  const spec = issueCreateFields.find((item) => item.id === 'customFields')!;
  const form = new FormData();
  for (const [key,value] of [
    ['customField.kind.location','cascade'], ['customField.location','Испания'], ['customField.location',''],
    ['customField.kind.supplies','checkboxes'], ['customField.supplies','Накладная'], ['customField.supplies','Акт'],
    ['customField.kind.groups','groups'], ['customField.groups','Ревизоры'],
    ['customField.kind.switch','hidden-switch'], ['customField.switch','false'],
  ]) form.append(key!,value!);
  expect(spec.read(form)).toEqual({location:['Испания'],supplies:['Накладная','Акт'],groups:['Ревизоры'],switch:false});
});

it('renders project textarea fields as rich text by default and uses a plain textarea when requested', async () => {
  const {ValueInput, ValueDisplay} = await import('./values');
  const field = {id:'notes', name:'Отчёт осмотра', kind:'textarea' as const, required:false, options:[]};
  const value = '**Буквальный текст**\nОсмотр';
  const rich = renderToStaticMarkup(<ValueInput field={field} value={value}/>);
  expect(rich).toContain('role="textbox"');
  expect(rich).not.toContain('<textarea');
  const plain = renderToStaticMarkup(<ValueInput field={{...field, renderer:'plain'}} value={value}/>);
  expect(plain).toContain('<textarea');
  expect(plain).toContain(value);
  const document = {type:'doc', version:1, content:[{type:'paragraph', content:[{type:'text', text:'Сверено', marks:[{type:'strong'}]}]}]};
  const displayed = renderToStaticMarkup(<ValueDisplay kind="textarea" options={[]} value={document}/>);
  expect(displayed).toContain('<strong>Сверено</strong>');
  const form = new FormData();
  form.append('customField.kind.notes', 'textarea');
  form.append('customField.document.notes', '1');
  form.append('customField.notes', JSON.stringify(document));
  const read = issueCreateFields.find((item) => item.id === 'customFields')!.read;
  expect(read(form)).toEqual({notes: document});
});

it('marks a field the source closed and offers to show it again only once no connection manages it',() => {
  const render = (extra: Partial<CustomFieldDefinition>) => {
    vi.mocked(usePages).mockImplementation(path => ({
      items: path === '/projects/p/custom-fields?manage=true' ? [{...field,...extra}] : [], hasMore:false, busy:false, loaded:true, more:vi.fn(), error:undefined,
    }));
    const project = {id:'p',name:'Склад',actions:['customfields.manage']};
    return renderToStaticMarkup(<MemoryRouter><Routes><Route element={<Outlet context={{project}}/>}><Route path="*" element={<ProjectFields/>}/></Route></Routes></MemoryRouter>);
  };
  const mark = 'Скрыто: источник закрыл это поле', button = 'Снова показать поле «Масса груза, кг»';
  expect([render({}).includes(mark),render({}).includes(button)]).toEqual([false,false]);
  expect([render({sourceClosed:{canShow:false}}).includes(mark),render({sourceClosed:{canShow:false}}).includes(button)]).toEqual([true,false]);
  expect([render({sourceClosed:{canShow:true}}).includes(mark),render({sourceClosed:{canShow:true}}).includes(button)]).toEqual([true,true]);
  const waiting = 'Правила процесса по этому полю ждут подтверждения', confirm = 'Подтвердить правила по полю «Масса груза, кг»';
  expect([render({}).includes(waiting),render({}).includes(confirm)]).toEqual([false,false]);
  expect([render({rulesUnconfirmed:true}).includes(waiting),render({rulesUnconfirmed:true}).includes(confirm)]).toEqual([true,true]);
  expect(render({rulesUnconfirmed:true,sourceClosed:{canShow:true}})).not.toContain(confirm);
  const dialog = (kind: 'show-again'|'confirm-rules') => renderToStaticMarkup(
    <FieldDecision kind={kind} path="/projects/p/custom-fields" field={field} close={() => undefined} done={() => undefined}/>);
  expect(dialog('show-again')).toContain('увидят все участники проекта');
  expect(dialog('confirm-rules')).toContain('будут проверять поле этого проекта');
});
