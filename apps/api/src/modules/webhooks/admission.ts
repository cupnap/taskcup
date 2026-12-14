// Only the lowest quarter permits a full outbound timeout. The other slots
// turn over quickly even when every first request stalls at once.
export const longRequestSlots = 'greatest(1,$1::int / 4)';
export const shortRequestMs = 650;

// A success clears the failure streak, but recent failures still restrict
// admission. Each subscription can use at most one fast slot at a time.
export const slotCeiling = `CASE
  WHEN coalesce(f.count,0)>0 OR s.failure_since IS NOT NULL
    OR s.last_failure_at>statement_timestamp()-interval '1 minute' THEN ${longRequestSlots}
  ELSE $1::int
END`;
