import {useText} from '../i18n';

export function RegionalTimestamp({value}: {value: string}) {
  const {date, relativeDate} = useText();
  const absolute = date(value);
  const relative = relativeDate(value);
  return <time dateTime={value} title={relative ? absolute : undefined}>{relative ?? absolute}</time>;
}
