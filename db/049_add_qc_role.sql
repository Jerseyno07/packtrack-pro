-- Adds the QC role (server/index.js's user_role zod enums + requireRole
-- calls already expect it) — the users.role column is a real Postgres enum
-- type, not a CHECK constraint, so the app-level enum changes alone weren't
-- enough; this is why creating a QC user failed with
-- "invalid input value for enum user_role: QC".
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'QC';
