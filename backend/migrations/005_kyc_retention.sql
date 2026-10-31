-- 005_kyc_retention.sql — ID images are deleted 90 days after the KYC decision.
--
-- The clock starts at the decision, pass or fail (kyc_decided_at); an
-- application nobody decides is cleared 90 days after it was submitted. After
-- deletion the image keys are emptied and kyc_images_deleted_at is set; the
-- decision record itself (outcome, reviewer, reason, ID type) stays.
-- A legal hold (open dispute or fraud report) pauses deletion and must say why.
-- kyc_review_notified_at: support was emailed that this applicant awaits review.

ALTER TABLE professionals
  ADD COLUMN kyc_decided_at         timestamptz,
  ADD COLUMN kyc_images_deleted_at  timestamptz,
  ADD COLUMN kyc_hold               boolean NOT NULL DEFAULT false,
  ADD COLUMN kyc_hold_reason        text,
  ADD COLUMN kyc_hold_set_at        timestamptz,
  ADD COLUMN kyc_review_notified_at timestamptz,
  ADD CONSTRAINT professionals_kyc_hold_needs_reason CHECK (NOT kyc_hold OR kyc_hold_reason IS NOT NULL);

-- The retention sweep's candidates: images still stored and not on hold.
CREATE INDEX professionals_kyc_retention_idx ON professionals ((COALESCE(kyc_decided_at, created_at)))
  WHERE (kyc_id_image_key IS NOT NULL OR kyc_selfie_key IS NOT NULL) AND NOT kyc_hold;
