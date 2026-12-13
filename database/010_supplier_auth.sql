ALTER TABLE providers
  ADD COLUMN login_email VARCHAR(255) NULL AFTER provider_name,
  ADD COLUMN password_hash VARCHAR(255) NULL AFTER login_email,
  ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1 AFTER password_hash,
  ADD UNIQUE KEY uq_providers_login_email (login_email);