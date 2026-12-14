import { useId, useRef, useState, type Ref } from 'react';
import { useText, type MessageKey } from '../i18n';

type Props = {
  label: string;
  files?: readonly File[];
  onFiles: (files: File[]) => void;
  accept?: string;
  multiple?: boolean;
  disabled?: boolean;
  hint?: MessageKey;
  dropLabel?: string;
  buttonLabel?: string;
  testId?: string;
};

type FilePickerInputProps = Pick<Props, 'onFiles' | 'accept' | 'multiple' | 'disabled' | 'testId'> & {
  inputRef: Ref<HTMLInputElement>;
  labelId?: string;
};

export function FilePickerInput({inputRef, onFiles, accept, multiple, disabled, labelId, testId}: FilePickerInputProps) {
  return <input ref={inputRef} hidden type="file" accept={accept} multiple={multiple} disabled={disabled}
    aria-labelledby={labelId} data-testid={testId} onChange={event => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = '';
      if (files.length && !disabled) onFiles(multiple ? files : files.slice(0,1));
    }}/>;
}

export function FilePicker({label, files, onFiles, accept, multiple, disabled, hint, dropLabel, buttonLabel, testId}:Props) {
  const {t}=useText();
  const id=useId();
  const input=useRef<HTMLInputElement>(null);
  const depth=useRef(0);
  const [dragging,setDragging]=useState(false);

  function choose(selected:FileList|null) {
    if (disabled || !selected?.length) return;
    const list=Array.from(selected);
    onFiles(multiple ? list : list.slice(0,1));
  }

  return <div className="field">
    <span className="file-picker-label" id={id}>{label}</span>
    <div className="file-picker" role="group" aria-labelledby={id} data-active={dragging || undefined}
      aria-describedby={hint ? id+'-hint' : undefined}
      onDragEnter={event=>{
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        depth.current++;
        if (!disabled) setDragging(true);
      }}
      onDragOver={event=>{
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect=disabled?'none':'copy';
      }}
      onDragLeave={()=>{
        depth.current=Math.max(0,depth.current-1);
        if (!depth.current) setDragging(false);
      }}
      onDrop={event=>{
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        depth.current=0;
        setDragging(false);
        choose(event.dataTransfer.files);
      }}>
      <FilePickerInput inputRef={input} onFiles={onFiles} accept={accept} multiple={multiple} disabled={disabled} labelId={id} testId={testId}/>
      <div className="button-row">
        <button className="btn" type="button" disabled={disabled} onClick={()=>input.current?.click()}>
          {buttonLabel??t('workspace.chooseFile')}
        </button>
        {!!files?.length && <button className="text-btn" type="button" disabled={disabled} onClick={()=>onFiles([])}>
          {t('workspace.clearFile')}
        </button>}
      </div>
      <span aria-live="polite">{files?.length ? files.map(file=>file.name).join(', ') : dropLabel??t('workspace.dropFile')}</span>
    </div>
    {hint && <small id={id+'-hint'}>{t(hint)}</small>}
  </div>;
}
