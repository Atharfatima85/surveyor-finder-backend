-- Id of the record in the first (MongoDB) version, so an import can be repeated without duplicates.
-- Two statements, because TiDB cannot index a column in the statement that adds it.
ALTER TABLE surveyors ADD COLUMN legacy_id CHAR(24) NULL;
ALTER TABLE surveyors ADD UNIQUE KEY uq_surveyors_legacy (legacy_id);
