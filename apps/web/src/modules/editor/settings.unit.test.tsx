import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import type { ChecklistTemplate, Project } from '@taskcup/shared';
import { Language, useText, type Locale, type MessageKey } from '../../i18n';
import { features } from '../../registry';
import { useActionLabel } from '../permissions/controls';
import { editorAccess } from './common';
import { TemplateForm } from './TemplateForm';
import { EmptyTemplates, TemplateList } from './Templates';
import { RendererForm } from './TextFields';
import { readTemplate } from './template-form';

const html = (node: ReactNode, locale: Locale = 'ru') => renderToStaticMarkup(<Language value={locale}>{node}</Language>);
const template = (name: string, count: number): ChecklistTemplate => ({
  id: crypto.randomUUID(), projectId: 'p', name, createdAt: '2026-11-28T10:00:00.000Z', updatedAt: '2026-11-28T10:00:00.000Z',
  items: Array.from({length: count}, (_, i) => 'Проверить узел доставки №' + (i + 1)),
});

describe('project settings navigation', () => {
  it('adds text fields and checklist templates as administrator settings sections', () => {
    const pages = features.flatMap((feature) => feature.projectPages ?? []);
    const text = pages.find((page) => page.path === 'settings/text-fields');
    const templates = pages.find((page) => page.path === 'settings/checklist-templates');
    expect(text?.permission).toBe('editor.manage');
    expect(templates?.permission).toBe('editor.manage');
    function Label({value}: {value: MessageKey}) {
      return <>{useText().t(value)}</>;
    }
    expect(html(<Label value={text!.label!}/>)).toBe('Текстовые поля');
    expect(html(<Label value={templates!.label!}/>, 'en')).toBe('Checklist templates');
    function Action() {
      return <>{useActionLabel()('editor.manage')}</>;
    }
    expect(html(<Action/>)).toBe('Настраивать текстовые поля и шаблоны чеклистов');
  });

  it('lets only an administrator of an active project change the settings', () => {
    const base = {actions: ['project.view', 'editor.manage'], archived: false} as Pick<Project, 'actions' | 'readActions' | 'archived'>;
    expect(editorAccess(base)).toEqual({view: true, write: true});
    expect(editorAccess({...base, actions: ['project.view']})).toEqual({view: false, write: false});
    expect(editorAccess({actions: ['project.view'], readActions: ['project.view', 'editor.manage'], archived: true}))
      .toEqual({view: true, write: false});
  });
});

describe('renderer form', () => {
  it('explains both renderers per field and marks the saved choice', () => {
    const markup = html(<RendererForm saved={{renderers: {description: 'rich', comment: 'plain'}}} path="/x" canWrite stored={vi.fn()}/>);
    for (const text of ['Описание задачи', 'Комментарии', 'Визуальный редактор', 'Простой текст', 'по умолчанию', 'Сохранить изменения'])
      expect(markup).toContain(text);
    expect(markup).toMatch(/name="description" checked="" value="rich"/);
    expect(markup).toMatch(/name="comment" checked="" value="plain"/);
    expect(markup).toMatch(/<button class="btn primary" type="submit" disabled="">/);
    expect(markup).not.toMatch(/[a-z]+\.[a-z]+\.[a-z]+/i);
  });

  it('is read-only without the manage permission and speaks English', () => {
    const markup = html(<RendererForm saved={{renderers: {description: 'plain', comment: 'rich'}}} path="/x" canWrite={false} stored={vi.fn()}/>, 'en');
    expect(markup).toContain('These settings are read-only.');
    expect(markup.match(/<fieldset class="editor-renderer" disabled="">/g)).toHaveLength(2);
    expect(markup).not.toContain('Save changes');
    expect(markup).toContain('Plain text');
  });
});

describe('checklist templates', () => {
  it('shows an empty state that tells what templates are for', () => {
    expect(html(<EmptyTemplates canWrite create={vi.fn()}/>)).toContain('Создайте шаблон для повторяющихся проверок');
    expect(html(<EmptyTemplates canWrite create={vi.fn()}/>)).toContain('Создать шаблон');
    expect(html(<EmptyTemplates canWrite={false} create={vi.fn()}/>)).not.toContain('<button');
  });

  it('lists templates with plural item counts, a preview and named actions', () => {
    const items = [template('Приёмка релиза', 3), template('Онбординг', 1), template('Закрытие квартала', 5), template('Аудит', 21)];
    const markup = html(<TemplateList items={items} canWrite open={vi.fn()}/>);
    for (const text of ['3 пункта', '1 пункт', '5 пунктов', '21 пункт', 'Проверить узел доставки №3', 'Изменить шаблон «Приёмка релиза»'])
      expect(markup).toContain(text);
    expect(markup).not.toContain('Проверить узел доставки №4<');
    expect(html(<TemplateList items={[items[0]!]} canWrite={false} open={vi.fn()}/>)).not.toContain('<button');
    expect(html(<TemplateList items={[items[1]!]} canWrite open={vi.fn()}/>, 'en')).toContain('1 item');
  });

  it('reads one item per line, trims and skips blank lines, and explains each problem', () => {
    expect(readTemplate('  Приёмка релиза ', ' Проверить миграции \n\n\tОбновить журнал\r\n  ')).toEqual({
      draft: {name: 'Приёмка релиза', items: ['Проверить миграции', 'Обновить журнал']},
    });
    expect(readTemplate('  ', 'Пункт').problem?.key).toBe('editor.nameRequired');
    expect(readTemplate('Приёмка', '\n \n').problem?.key).toBe('editor.itemsRequired');
    expect(readTemplate('Приёмка', Array.from({length: 101}, (_, i) => 'Пункт ' + i).join('\n')).problem)
      .toEqual({key: 'editor.itemsTooMany', fields: {max: '100'}});
    expect(readTemplate('Приёмка', 'Первый\n\n' + 'ш'.repeat(256)).problem).toEqual({key: 'editor.itemTooLong', fields: {line: '3', max: '255'}});
    expect(readTemplate('Приёмка', Array.from({length: 100}, (_, i) => 'Пункт ' + i).join('\n')).problem).toBeUndefined();
  });

  it('opens the edit dialog with the saved name and one item per line', () => {
    const current = template('Приёмка релиза', 2);
    const markup = html(<TemplateForm title={current.name} current={current} close={vi.fn()} submit={vi.fn()}/>);
    expect(markup).toContain('value="Приёмка релиза"');
    expect(markup).toContain('Проверить узел доставки №1\nПроверить узел доставки №2</textarea>');
    expect(markup).toContain('2 из 100');
    expect(markup).toContain('Каждый пункт — с новой строки');
    expect(markup).toContain('aria-label="Закрыть"');
  });
});
