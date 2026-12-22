-- City-scoped price override for materials — mirrors min_stock_levels'
-- (warehouse_id, material_id) pattern, keyed by city instead since pricing
-- is managed per city (one PM Store per city) and the reports are already
-- city-scoped. Falls back to materials.master_price when no override
-- exists for a given city.
CREATE TABLE material_city_prices (
  city          VARCHAR(60) NOT NULL,
  material_id   BIGINT NOT NULL REFERENCES materials(id),
  price         NUMERIC(12,2) NOT NULL,
  updated_by    BIGINT REFERENCES users(id),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (city, material_id)
);

-- NULL = a change to the global master_price (existing behavior); set = a
-- change to that city's override. One shared history table, since the row
-- shape (material, old/new price, who, when, source file) is identical.
ALTER TABLE material_price_history ADD COLUMN city VARCHAR(60);
