CREATE TABLE IF NOT EXISTS evaluation_criteria (
  criterion_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  evaluation_type VARCHAR(32) NOT NULL,
  criterion_code VARCHAR(40) NOT NULL,
  criterion_name VARCHAR(100) NOT NULL,
  PRIMARY KEY (criterion_id),
  UNIQUE KEY uq_evaluation_criteria_type_code
    (evaluation_type, criterion_code),
  UNIQUE KEY uq_evaluation_criteria_id_type
    (criterion_id, evaluation_type),
  CONSTRAINT chk_evaluation_criteria_type
    CHECK (evaluation_type IN (
      'PROCUREMENT_INTERACTION',
      'POST_COMPLETION'
    ))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS evaluations (
  evaluation_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  engagement_id BIGINT UNSIGNED NOT NULL,
  evaluation_type VARCHAR(32) NOT NULL,
  evaluator_assignment_id BIGINT UNSIGNED NOT NULL,
  evaluated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  comments VARCHAR(2000) NULL,
  PRIMARY KEY (evaluation_id),
  UNIQUE KEY uq_evaluations_engagement_type
    (engagement_id, evaluation_type),
  UNIQUE KEY uq_evaluations_id_type
    (evaluation_id, evaluation_type),
  CONSTRAINT chk_evaluations_type
    CHECK (evaluation_type IN (
      'PROCUREMENT_INTERACTION',
      'POST_COMPLETION'
    )),
  CONSTRAINT fk_evaluations_engagement
    FOREIGN KEY (engagement_id)
    REFERENCES engagements (engagement_id)
    ON DELETE RESTRICT,
  CONSTRAINT fk_evaluations_evaluator_assignment
    FOREIGN KEY (evaluator_assignment_id)
    REFERENCES project_assignments (assignment_id)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS evaluation_scores (
  evaluation_id BIGINT UNSIGNED NOT NULL,
  evaluation_type VARCHAR(32) NOT NULL,
  criterion_id BIGINT UNSIGNED NOT NULL,
  score TINYINT UNSIGNED NOT NULL,
  PRIMARY KEY (evaluation_id, criterion_id),
  CONSTRAINT chk_evaluation_score_range
    CHECK (score BETWEEN 1 AND 5),
  CONSTRAINT fk_evaluation_scores_evaluation_type
    FOREIGN KEY (evaluation_id, evaluation_type)
    REFERENCES evaluations (evaluation_id, evaluation_type)
    ON DELETE CASCADE,
  CONSTRAINT fk_evaluation_scores_criterion_type
    FOREIGN KEY (criterion_id, evaluation_type)
    REFERENCES evaluation_criteria (criterion_id, evaluation_type)
    ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO evaluation_criteria
  (evaluation_type, criterion_code, criterion_name)
VALUES
  ('PROCUREMENT_INTERACTION', 'RESPONSIVENESS', 'Responsiveness'),
  ('PROCUREMENT_INTERACTION', 'QUOTATION_QUALITY', 'Quotation Quality'),
  ('PROCUREMENT_INTERACTION', 'COMMUNICATION', 'Communication')
ON DUPLICATE KEY UPDATE
  criterion_name = VALUES(criterion_name);
