export function SearchSnippet({ text }: {text: string}) {
  return (
    <span className="query-highlight">
      {text.split(/(⟦[^⟧]*⟧)/g).map((part, index) =>
        part.startsWith('⟦') && part.endsWith('⟧')
          ? <mark key={index}>{part.slice(1, -1)}</mark>
          : part,
      )}
    </span>
  );
}
