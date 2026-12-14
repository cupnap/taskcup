import type { KeyboardEvent, ReactNode } from 'react';

export function PopoverForm({submit, children, className}: {submit: () => void; children: ReactNode; className?: string}) {
  function keydown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    if (target instanceof HTMLButtonElement) return;
    if (target instanceof HTMLTextAreaElement && !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    event.stopPropagation();
    submit();
  }
  return <div className={'rt-form' + (className ? ' ' + className : '')} role="group" onKeyDown={keydown}>{children}</div>;
}
