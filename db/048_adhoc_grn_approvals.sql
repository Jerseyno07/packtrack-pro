-- Adhoc GRN price-entry approval flow: when grn_type != 'STO_NOT_FOUND', the
-- operator enters a price per unit, which must be approved by a named person
-- before it posts to stock_ledger. See Obsidian note 22.
ALTER TABLE warehouses ADD COLUMN approver_user_id BIGINT REFERENCES users(id);

CREATE TABLE adhoc_grn_approvals (
  id                 BIGSERIAL PRIMARY KEY,
  warehouse_id       BIGINT NOT NULL REFERENCES warehouses(id),
  vendor_name        VARCHAR(120) NOT NULL,
  grn_type           VARCHAR(30) NOT NULL,
  remarks            TEXT,
  grn_date           DATE NOT NULL,
  invoice_image_path VARCHAR(255) NOT NULL,
  submitted_by       BIGINT NOT NULL REFERENCES users(id),
  submitted_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  status             VARCHAR(20) NOT NULL DEFAULT 'PENDING', -- PENDING, APPROVED, REJECTED
  decided_by         BIGINT REFERENCES users(id),            -- null if decided via the public token link
  decided_at         TIMESTAMPTZ,
  decision_note      TEXT,
  approve_token      VARCHAR(64) NOT NULL UNIQUE,
  token_expires_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE adhoc_grn_approval_lines (
  id            BIGSERIAL PRIMARY KEY,
  approval_id   BIGINT NOT NULL REFERENCES adhoc_grn_approvals(id) ON DELETE CASCADE,
  material_id   BIGINT NOT NULL REFERENCES materials(id),
  grn_qty       NUMERIC(12,3) NOT NULL,
  unit_price    NUMERIC(12,2) NOT NULL
);

CREATE INDEX idx_adhoc_grn_approvals_status ON adhoc_grn_approvals(status);
