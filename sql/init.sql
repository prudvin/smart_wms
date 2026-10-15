CREATE DATABASE IF NOT EXISTS smart_wms CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE smart_wms;

CREATE TABLE IF NOT EXISTS users (
  id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(50) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  full_name VARCHAR(100) NOT NULL DEFAULT 'Super User',
  roles JSON NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

SELECT 'Database initialized successfully.' AS status;
