DO $$ BEGIN
  EXECUTE format('ALTER DATABASE %I SET jit = %L', current_database(), 'off');
END $$;
