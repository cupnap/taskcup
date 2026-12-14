import {useState} from 'react';
import {projectAccessModeSchema, projectDefaultAssigneeSchema, projectFeatureEnabled, projectFeatureSchema, projectManagementSchema, projectTypeSchema, type Project} from '@taskcup/shared';
export {projectFeatureEnabled};
import {useText} from '../../i18n';
import {Field, Notice, ProjectMark} from '../../ui/components';
import {FilePicker} from '../../ui/FilePicker';
import {avatarImage, avatarImageTypes} from '../../ui/identity';
import {usePages, useTask} from '../../ui/hooks';

const icons = ['folder','software','business','rocket','bug','briefcase','team'] as const;
export const projectFeatures = projectFeatureSchema.options;
export function projectPageAvailable(project:Project,path:string) {
  if (path === 'settings/migration' || path === 'settings/work-types') return project.management === 'team';
  const feature = routeFeature(path);
  return !feature || projectFeatureEnabled(project,feature);
}
type CategoryOption = {id:string; name:string};

export function ProjectModel({value, onChange, locked}: {
  value:NonNullable<Project['management']>; onChange:(value:NonNullable<Project['management']>) => void; locked?:boolean;
}) {
  const {t} = useText();
  return <Field label={t('projects.management')} hint={`projects.management.${value}Hint`}>
    <select value={value} disabled={locked} onChange={event => onChange(projectManagementSchema.parse(event.currentTarget.value))}>
      {projectManagementSchema.options.map(model => <option key={model} value={model}>{t(`projects.management.${model}`)}</option>)}
    </select>
  </Field>;
}

export function ProjectType({value, onChange, locked}: {
  value:NonNullable<Project['type']>; onChange:(value:NonNullable<Project['type']>) => void; locked?:boolean;
}) {
  const {t} = useText();
  return <Field label={t('projects.type')}>
    <select name="type" value={value} disabled={locked} onChange={event => onChange(projectTypeSchema.parse(event.currentTarget.value))}>
      {projectTypeSchema.options.map(type => <option key={type} value={type}>{t(`projects.type.${type}`)}</option>)}
    </select>
  </Field>;
}

export function AccessMode({value, onChange, locked}: {
  value:NonNullable<Project['accessMode']>; onChange:(value:NonNullable<Project['accessMode']>) => void; locked?:boolean;
}) {
  const {t} = useText();
  return <Field label={t('projects.accessMode')} hint={`projects.accessMode.${value}Hint`}>
    <select name="accessMode" value={value} disabled={locked} onChange={event => onChange(projectAccessModeSchema.parse(event.currentTarget.value))}>
      {projectAccessModeSchema.options.map(mode => <option key={mode} value={mode}>{t(`projects.accessMode.${mode}`)}</option>)}
    </select>
  </Field>;
}

export function DefaultAssignee({value = 'unassigned', disabled}: {value?:Project['defaultAssignee']; disabled?:boolean}) {
  const {t} = useText();
  return <Field label={t('projects.defaultAssignee')}>
    <select name="defaultAssignee" defaultValue={value} disabled={disabled}>
      {projectDefaultAssigneeSchema.options.map(option => <option key={option} value={option}>{t(`projects.defaultAssignee.${option}`)}</option>)}
    </select>
  </Field>;
}

export function CategoryPicker({selected, selectedName, disabled, filter = false, version}: {
  selected?:string | null; selectedName?:string; disabled?:boolean; filter?:boolean; version?:number;
}) {
  const {t} = useText();
  const categories = usePages<CategoryOption>(disabled ? null : '/projects/categories', version);
  return <div className="project-paginated-picker">
    <Field label={t('projects.category')}>
      <select name="categoryId" defaultValue={selected ?? ''} disabled={disabled}>
        <option value="">{t(filter ? 'projects.allCategories' : 'projects.noCategory')}</option>
        {selected && !categories.items.some(({id}) => selected === id) && <option value={selected}>{selectedName ?? t('projects.category')}</option>}
        {categories.items.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
      </select>
    </Field>
    {categories.hasMore && <button type="button" className="text-btn" onClick={categories.more} disabled={categories.busy}>{t('workspace.more')}</button>}
    {!disabled && <Notice error={categories.error} />}
  </div>;
}

export function AvatarPicker({projectKey, value, onChange, disabled, onBusy}: {
  projectKey:string; value:string | null; onChange:(value:string | null) => void; disabled:boolean; onBusy:(value:boolean) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [file, setFile] = useState<File>();
  const custom = !!value?.startsWith('data:image/');
  return <div className="project-avatar-picker">
    <div className="project-avatar-choice">
      <ProjectMark value={projectKey} avatar={value} />
      <Field label={t('projects.avatar')}>
        <select value={custom ? 'custom' : value ?? ''} disabled={disabled || task.busy} onChange={event => {
          setFile(undefined);
          onChange(event.currentTarget.value || null);
        }}>
          <option value="">{t('projects.avatarDefault')}</option>
          {icons.map(icon => <option key={icon} value={icon}>{t(`projects.avatar.${icon}`)}</option>)}
          {custom && <option value="custom">{t('projects.avatarCustom')}</option>}
        </select>
      </Field>
    </div>
    {!disabled && <FilePicker label={t('projects.avatarCustom')} hint="projects.avatarHelp" files={file ? [file] : []}
      accept={avatarImageTypes.join(',')} disabled={task.busy} onFiles={([next]) => {
        if (!next) {setFile(undefined); onChange(null); return;}
        onBusy(true);
        void task.run(async () => {
          const avatar = await avatarImage(next);
          setFile(next);
          onChange(avatar);
        }).finally(() => onBusy(false));
      }} />}
    <Notice error={task.error} />
  </div>;
}

export function routeFeature(path:string) {
  if (path === 'settings/development') return 'code';
  const root = path.split('/')[0];
  return projectFeatures.find(feature => feature === root);
}
