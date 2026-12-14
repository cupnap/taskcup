CREATE INDEX CONCURRENTLY IF NOT EXISTS goal_schedule_user_zone ON users(time_zone) WHERE time_zone IS NOT NULL;
