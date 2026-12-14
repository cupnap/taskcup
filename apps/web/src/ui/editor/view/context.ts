import { createContext, useContext } from 'react';

export type ViewMedia = {url: string; name: string; preview: boolean};
export type ViewTools = {
  mentionName: (id: string) => string | undefined;
  media: (id: string) => ViewMedia | undefined;
  taskState: (localId: string, state: 'TODO' | 'DONE') => 'TODO' | 'DONE';
  toggleTask?: (localId: string, state: 'TODO' | 'DONE') => void;
  isBusy?: (localId: string) => boolean;
};

export const ViewContext = createContext<ViewTools>({
  mentionName: () => undefined,
  media: () => undefined,
  taskState: (_id, state) => state,
});
export const useView = () => useContext(ViewContext);
