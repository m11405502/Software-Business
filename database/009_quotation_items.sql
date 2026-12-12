ALTER TABLE quotations
  ADD COLUMN total_amount_twd DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER unit_price,
  ADD COLUMN verification_status VARCHAR(32) NOT NULL DEFAULT 'UNVERIFIED' AFTER status,
  ADD COLUMN verified_note VARCHAR(500) NULL AFTER verification_status,
  ADD COLUMN submitted_at TIMESTAMP NULL AFTER status,
  ADD COLUMN verified_at TIMESTAMP NULL AFTER verification_status;

CREATE TABLE IF NOT EXISTS quotation_items (
  quotation_item_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  quotation_id BIGINT UNSIGNED NOT NULL,
  requirement_item_id BIGINT UNSIGNED NOT NULL,
  offered_quantity DECIMAL(13, 3) NOT NULL,
  unit_price_twd DECIMAL(12, 2) NOT NULL,
  subtotal_twd DECIMAL(14, 2) NOT NULL,
  proposed_delivery_date DATE NULL,
  item_note VARCHAR(300) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (quotation_item_id),
  UNIQUE KEY uq_quotation_requirement_item (quotation_id, requirement_item_id),
  KEY idx_qi_quotation (quotation_id),
  KEY idx_qi_req_item (requirement_item_id),
  CONSTRAINT fk_qi_quotation
    FOREIGN KEY (quotation_id) REFERENCES quotations (quotation_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_qi_req_item
    FOREIGN KEY (requirement_item_id) REFERENCES requirement_items (item_id)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;