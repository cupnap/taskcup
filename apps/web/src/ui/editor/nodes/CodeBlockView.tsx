import { NodeViewContent, NodeViewWrapper, type ReactNodeViewProps } from '@tiptap/react';
import { useState } from 'react';
import { codeLanguages } from '@taskcup/shared';
import { useText } from '../../../i18n';
import { copyText } from '../clipboard';
import { Glyph } from '../icons';

export function CodeBlockView({node, updateAttributes, editor}: ReactNodeViewProps) {
  const {t} = useText();
  const [copied, setCopied] = useState(false);
  const language = (node.attrs.language as string | null) ?? 'plaintext';
  return (
    <NodeViewWrapper className="rt-code rt-code-edit">
      <div className="rt-code-head" contentEditable={false}>
        <select aria-label={t('issues.editor.language')} value={language} disabled={!editor.isEditable}
          onChange={(event) => updateAttributes({language: event.target.value === 'plaintext' ? null : event.target.value})}>
          {codeLanguages.map((value) => (
            <option key={value} value={value}>{value === 'plaintext' ? t('issues.editor.lang.plaintext') : value}</option>
          ))}
        </select>
        <button type="button" className="rt-code-copy" onClick={() => {
          void copyText(node.textContent).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }, () => setCopied(false));
        }}>
          <Glyph name={copied ? 'check' : 'copy'} /><span>{t(copied ? 'issues.editor.copied' : 'issues.editor.copyCode')}</span>
        </button>
      </div>
      <pre dir="ltr" spellCheck={false}><NodeViewContent<'code'> as="code" /></pre>
    </NodeViewWrapper>
  );
}
