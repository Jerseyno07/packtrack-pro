-- City-wise Slack reporting: each city gets its own channel for automated
-- reports (audit-not-done alert, inventory vs avg consumption). Kept as a DB
-- table (not env vars) so channels can be added/changed without a redeploy.
CREATE TABLE city_slack_channels (
  city        VARCHAR(80) PRIMARY KEY,
  channel_id  VARCHAR(20),   -- Slack channel ID (e.g. C08XXXXXXXX); NULL = not configured yet, report skips that city
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO city_slack_channels (city, channel_id) VALUES
  ('Bangalore', NULL),
  ('Chennai', NULL),
  ('Coimbatore', NULL),
  ('Hyderabad', NULL),
  ('Jaipur', NULL),
  ('Mumbai', NULL),
  ('Nashik', NULL),
  ('Trichy', NULL);
