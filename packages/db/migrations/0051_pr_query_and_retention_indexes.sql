-- Query and retention indexes (non-destructive).
-- Accelerates project/state/updated sorting and bounded age pruning of pr_state_events.
CREATE INDEX IF NOT EXISTS idx_pull_requests_project_state_updated
  ON pull_requests(project_id, state, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_pr_state_events_observed_at
  ON pr_state_events(observed_at);
