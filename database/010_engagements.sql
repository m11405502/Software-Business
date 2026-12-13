CREATE TABLE engagements (
  engagement_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  rfq_id BIGINT UNSIGNED NOT NULL,
  quotation_id BIGINT UNSIGNED NOT NULL,
  awarded_by_assignment_id BIGINT UNSIGNED NOT NULL,
  awarded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  active_rfq_id BIGINT UNSIGNED
    GENERATED ALWAYS AS (
      CASE WHEN status = 'ACTIVE' THEN rfq_id ELSE NULL END
    ) STORED,

  PRIMARY KEY (engagement_id),
  UNIQUE KEY uq_engagement_active_rfq (active_rfq_id),
  UNIQUE KEY uq_engagement_quotation (quotation_id),

  CONSTRAINT chk_engagement_status
    CHECK (status IN ('ACTIVE', 'CANCELLED')),
  CONSTRAINT fk_engagement_rfq
    FOREIGN KEY (rfq_id) REFERENCES rfqs (rfq_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_engagement_quotation
    FOREIGN KEY (quotation_id) REFERENCES quotations (quotation_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_engagement_awarded_by_assignment
    FOREIGN KEY (awarded_by_assignment_id)
    REFERENCES project_assignments (assignment_id)
    ON DELETE RESTRICT
) ENGINE=InnoDB;
