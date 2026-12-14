import { useState } from 'react';
import { useText } from '../../i18n';
import type { IssueWebExtensions } from '../issues/extensions';
import { VersionPicker } from './VersionPicker';

export const issueVersionFields = ['fixVersions', 'affectedVersions'] as const;

export default {
  createFields: issueVersionFields.map(field => ({
    id: field,
    Field: function CreateVersions({project}) {
      const {t} = useText();
      const [value, setValue] = useState<string[]>([]);
      return <VersionPicker projectId={project.id} label={t(`releases.${field}`)} name={field} value={value} onChange={setValue} multiple />;
    },
    read(form) {
      const ids = form.getAll(field);
      return ids.length ? ids : undefined;
    },
  })),
} satisfies IssueWebExtensions;
