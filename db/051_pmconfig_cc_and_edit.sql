-- PM Config: CC facility on each scan, in-place edit tracking, and the
-- admin-defined repeating scan-cycle schedule (which category is today's
-- soft target).
ALTER TABLE sku_validation_scans
  ADD COLUMN cc_facility_code VARCHAR(10),
  ADD COLUMN edited_at TIMESTAMPTZ,
  ADD COLUMN edited_by BIGINT REFERENCES users(id);

-- Several categories can share a day_number (that day's soft-target list);
-- the cycle repeats once it passes the highest day_number on file.
CREATE TABLE pmconfig_scan_cycle_days (
  day_number BIGINT NOT NULL,
  category   VARCHAR(100) NOT NULL,
  PRIMARY KEY (day_number, category)
);

-- Singleton row — the calendar date treated as "Day 1" of the cycle.
CREATE TABLE pmconfig_scan_cycle_config (
  id          BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  anchor_date DATE NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
