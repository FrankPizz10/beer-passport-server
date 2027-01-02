-- Read-only catalog assertions for the disposable migration rehearsal.
-- Prisma cannot represent these CHECKs and trigger functions.
DO $verify$
DECLARE
  expected record;
BEGIN
  FOR expected IN SELECT * FROM (VALUES
    ('friends', 'friends_user_order_check'),
    ('discovery_decisions', 'discovery_decisions_target_present'),
    ('artwork_assets', 'artwork_assets_role_check'),
    ('artwork_assets', 'artwork_assets_rights_check'),
    ('artwork_versions', 'artwork_versions_sha256_check'),
    ('artwork_variants', 'artwork_variants_sha256_check'),
    ('artwork_derivatives', 'artwork_derivatives_sha256_check'),
    ('artwork_assignments', 'artwork_assignments_one_target_check'),
    ('artwork_assignments', 'artwork_assignments_target_role_check'),
    ('avatar_catalog', 'avatar_catalog_approved_id_check')
  ) AS checks(table_name, constraint_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = expected.table_name
        AND c.conname = expected.constraint_name AND c.contype = 'c' AND c.convalidated
    ) THEN
      RAISE EXCEPTION 'Missing or unvalidated CHECK %.%', expected.table_name, expected.constraint_name;
    END IF;
  END LOOP;
  FOR expected IN SELECT * FROM (VALUES
    ('users', 'users_avatar_published_check'),
    ('artwork_reviewed_policies', 'artwork_policy_immutable'),
    ('artwork_lifecycle_events', 'artwork_lifecycle_append_only'),
    ('artwork_variants', 'artwork_variant_immutable'),
    ('artwork_derivatives', 'artwork_derivative_immutable'),
    ('artwork_versions', 'artwork_version_reference_immutable'),
    ('artwork_assignments', 'artwork_assignment_pin')
  ) AS triggers(table_name, trigger_name)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger g
      JOIN pg_class t ON t.oid = g.tgrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = expected.table_name
        AND g.tgname = expected.trigger_name AND NOT g.tgisinternal AND g.tgenabled IN ('O', 'A')
    ) THEN
      RAISE EXCEPTION 'Missing or disabled trigger %.%', expected.table_name, expected.trigger_name;
    END IF;
  END LOOP;
END $verify$;
