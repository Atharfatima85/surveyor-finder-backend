-- Used where several instances of the app run (Vercel). A single server keeps its counters in memory.
CREATE TABLE rate_limits (
  id CHAR(64) NOT NULL PRIMARY KEY,
  hits INT UNSIGNED NOT NULL,
  resets_at DATETIME NOT NULL,
  KEY ix_rate_limits_resets (resets_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
