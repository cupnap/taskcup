import type { ReactNode } from 'react';
import { common, createLowlight } from 'lowlight';
import { codeLanguages, type CodeLanguage } from '@taskcup/shared';

export const lowlight = createLowlight(common);

type HastNode = {type: string; value?: string; tagName?: string; properties?: {className?: unknown}; children?: HastNode[]};

function render(nodes: HastNode[] | undefined, prefix: string): ReactNode[] {
  return (nodes ?? []).map((node, index) => {
    const key = prefix + '.' + index;
    if (node.type === 'text') return node.value ?? '';
    if (node.type !== 'element') return null;
    const names = Array.isArray(node.properties?.className) ? node.properties.className : [];
    const className = names.filter((name): name is string => typeof name === 'string' && /^hljs-[\w-]+$/.test(name)).join(' ');
    return <span key={key} className={className || undefined}>{render(node.children, key)}</span>;
  });
}

export function isCodeLanguage(value: unknown): value is CodeLanguage {
  return typeof value === 'string' && (codeLanguages as readonly string[]).includes(value);
}

export function HighlightedCode({code, language}: {code: string; language?: string}) {
  if (!language || !isCodeLanguage(language) || language === 'plaintext' || !lowlight.registered(language)) return <>{code}</>;
  const tree = lowlight.highlight(language, code) as unknown as HastNode;
  return <>{render(tree.children, 'h')}</>;
}
