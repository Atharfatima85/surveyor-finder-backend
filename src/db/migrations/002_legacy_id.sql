-- Id of the record in the first (MongoDB) version, so an import can be repeated without duplicates.
ALTER TABLE surveyors
  ADD COLUMN legacy_id CHAR(24) NULL,
  ADD UNIQUE KEY uq_surveyors_legacy (legacy_id);
