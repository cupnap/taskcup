import {useState} from 'react';
import {useText} from '../../i18n';
import {useBoardResource} from '../boards/api';

export function useTimePage<T extends {nextCursor: string | null}>(endpoint: string | null, revision = 0) {
  const [position, setPosition] = useState<{endpoint: string | null; pages: string[]}>({endpoint, pages: []});
  const pages = position.endpoint === endpoint ? position.pages : [];
  const cursor = pages.at(-1);
  const path = endpoint && cursor ? endpoint + '&' + new URLSearchParams({cursor}) : endpoint;
  const result = useBoardResource<T>(path, revision);
  return {
    ...result,
    canBack: pages.length > 0,
    canNext: Boolean(result.data?.nextCursor),
    back: () => setPosition({endpoint, pages: pages.slice(0, -1)}),
    next: () => {
      if (result.data?.nextCursor) setPosition({endpoint, pages: [...pages, result.data.nextCursor]});
    },
  };
}

export function PageControls({canBack, canNext, back, next}: {
  canBack: boolean; canNext: boolean; back: () => void; next: () => void;
}) {
  const {t} = useText();
  if (!canBack && !canNext) return null;
  return <div className="button-row worklog-pagination">
    <button className="btn" type="button" disabled={!canBack} onClick={back}>{t('worklog.previousPage')}</button>
    <button className="btn" type="button" disabled={!canNext} onClick={next}>{t('worklog.nextPage')}</button>
  </div>;
}
