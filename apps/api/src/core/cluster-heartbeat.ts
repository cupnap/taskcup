// A replica that reported within this window is serving traffic.
export const activeHeartbeat = "statement_timestamp()-interval '20 seconds'";
