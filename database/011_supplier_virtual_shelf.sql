CREATE TABLE IF NOT EXISTS provider_shelf_items (
    shelf_item_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    provider_id BIGINT UNSIGNED NOT NULL,
    item_name VARCHAR(255) NOT NULL,
    specification VARCHAR(500) NULL,
    unit_code VARCHAR(30) NOT NULL DEFAULT 'UNIT',
    reference_unit_price_twd DECIMAL(13,2) NOT NULL DEFAULT 0.00,
    available_qty DECIMAL(13,2) NULL,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_shelf_provider (provider_id, is_active),
    CONSTRAINT fk_shelf_provider
        FOREIGN KEY (provider_id) REFERENCES providers (provider_id)
        ON DELETE CASCADE
) ENGINE=InnoDB;