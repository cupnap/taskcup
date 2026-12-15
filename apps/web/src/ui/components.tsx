import {
  cloneElement,
  useId,
  type ReactElement,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { Link } from 'react-router-dom';
import { useText, type MessageKey } from '../i18n';
import { Icon, type IconName } from './icon';
import { initials } from './identity';
import { BrandMark } from './BrandMark';
import {usePageTitle, useSitePresentation} from '../modules/admin-settings/presentation';

export function Logo({to = '/'}: {to?: string}) {
  const { t } = useText();
  const {settings} = useSitePresentation();
  const name = settings?.name ?? t('workspace.brand');
  const logo = settings?.appearance.logo;
  return (
    <Link className="brand" to={to} aria-label={t('workspace.brandHome', {name})} title={name}>
      {logo ? <img className="site-brand-image" alt="" src={logo} /> : <BrandMark />}
      <span className="site-brand-name">{name}</span>
    </Link>
  );
}
export function Avatar({ name, src }: { name: string; src?: string | null }) {
  const { locale } = useText();
  return (
    <span className="avatar" aria-hidden="true">
      {src ? <img src={src} alt="" /> : initials(name, locale)}
    </span>
  );
}
const projectIcons: ReadonlyMap<string, IconName> = new Map([
  ['software', 'board'], ['business', 'layers'], ['rocket', 'bolt'], ['bug', 'bug'],
  ['briefcase', 'archive'], ['team', 'users'],
]);
export function ProjectMark({ value, avatar }: { value: string; avatar?: string | null }) {
  const colors = ['ocean', 'violet', 'teal', 'amber', 'rose'];
  const sum = Array.from(value).reduce(
    (hash, char) => hash + char.charCodeAt(0),
    0,
  );
  return (
    <span
      className={'project-mark ' + colors[sum % colors.length]}
      aria-hidden="true"
    >
      {avatar?.startsWith('data:image/') ? <img src={avatar} alt="" /> : <Icon name={(avatar && projectIcons.get(avatar)) || 'folder'} />}
    </span>
  );
}
export function Notice({
  error,
  success,
}: {
  error?: string;
  success?: MessageKey;
}) {
  const { t, errorText } = useText();
  if (error)
    return (
      <p role="alert" className="notice error">
        {errorText(error)}
      </p>
    );
  return success ? (
    <p role="status" className="notice success">
      {t(success)}
    </p>
  ) : null;
}
export function Loading() {
  const { t } = useText();
  return (
    <p role="status" className="loading">
      {t('workspace.loading')}
    </p>
  );
}
export function Field({
  label,
  hint,
  hintText,
  children,
}: {
  label: string;
  hint?: MessageKey;
  hintText?: string;
  children: ReactElement<{ id?: string; 'aria-describedby'?: string }>;
}) {
  const { t } = useText();
  const id = useId();
  const description = hintText ?? (hint && t(hint));
  const hintId = description ? id + '-hint' : undefined;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {cloneElement(children, { id, 'aria-describedby': hintId })}
      {description && <small id={hintId}>{description}</small>}
    </div>
  );
}
export function Input({
  label,
  hint,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: MessageKey;
}) {
  return (
    <Field label={label} hint={hint}>
      <input {...props} />
    </Field>
  );
}
export function Title({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  usePageTitle(title);
  return (
    <div className="page-heading">
      <h1>{title}</h1>
      {children}
    </div>
  );
}
export function Badge({
  text,
  variant = '',
}: {
  text: string;
  variant?: string;
}) {
  return <span className={'badge ' + variant}>{text}</span>;
}
export function EmptyState({
  icon,
  title,
  hint,
  children,
}: {
  icon: IconName;
  title: string;
  hint: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty compact-empty">
      <span className="empty-icon"><Icon name={icon} /></span>
      <h2>{title}</h2>
      <p>{hint}</p>
      {children}
    </div>
  );
}
