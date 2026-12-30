-- Connect as beerpassport_artwork_admin after provisioning.
DO $verify$
DECLARE
  role_row pg_roles%ROWTYPE;
  tbl record;
  col record;
  seq record;
  privilege text;
  allowed text[];
  column_allowed boolean;
BEGIN
  SELECT * INTO role_row FROM pg_roles WHERE rolname = current_user;
  IF current_user <> 'beerpassport_artwork_admin' OR session_user <> current_user
    OR NOT role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreatedb
    OR role_row.rolcreaterole OR role_row.rolinherit OR role_row.rolreplication
    OR role_row.rolbypassrls OR EXISTS (
      SELECT 1 FROM pg_auth_members WHERE member = role_row.oid
    ) OR has_database_privilege(current_user, current_database(), 'CREATE')
      OR has_schema_privilege(current_user, 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Unexpected artwork admin role identity or attributes';
  END IF;

  FOR tbl IN SELECT c.oid, c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF (SELECT relowner FROM pg_class WHERE oid = tbl.oid) = role_row.oid THEN
      RAISE EXCEPTION 'Artwork admin owns public.%', tbl.relname;
    END IF;
    allowed := CASE
      WHEN tbl.relname IN ('artwork_assets', 'artwork_versions', 'artwork_assignments')
        THEN ARRAY['SELECT', 'INSERT', 'UPDATE']
      WHEN tbl.relname IN ('artwork_variants', 'artwork_derivatives', 'artwork_assignment_events',
        'artwork_reviewed_policies', 'artwork_lifecycle_events') THEN ARRAY['SELECT', 'INSERT']
      WHEN tbl.relname = 'artwork_revision' THEN ARRAY['SELECT', 'UPDATE']
      WHEN tbl.relname IN ('beers', 'styles', 'categories', 'breweries', 'collections', 'avatar_catalog')
        THEN ARRAY['SELECT']
      ELSE ARRAY[]::text[]
    END;
    FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    LOOP
      IF has_table_privilege(current_user, tbl.oid, privilege) <> (privilege = ANY(allowed)) THEN
        RAISE EXCEPTION 'Unexpected % table privilege on public.%', privilege, tbl.relname;
      END IF;
    END LOOP;
    FOR col IN SELECT attnum, attname FROM pg_attribute
      WHERE attrelid = tbl.oid AND attnum > 0 AND NOT attisdropped
    LOOP
      FOREACH privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']
      LOOP
        column_allowed := privilege = ANY(allowed) OR
          (privilege = 'SELECT' AND (
            (tbl.relname = 'users' AND col.attname IN ('id', 'uid')) OR
            (tbl.relname = 'admin_access_grants' AND col.attname = 'uid')
          ));
        IF has_column_privilege(current_user, tbl.oid, col.attnum, privilege) <> column_allowed THEN
          RAISE EXCEPTION 'Unexpected % column privilege on public.%.%', privilege, tbl.relname, col.attname;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  FOR seq IN SELECT c.oid, c.relname FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S'
  LOOP
    IF has_sequence_privilege(current_user, seq.oid, 'USAGE') <> (seq.relname IN (
      'artwork_assets_id_seq', 'artwork_versions_id_seq', 'artwork_assignments_id_seq',
      'artwork_variants_id_seq', 'artwork_derivatives_id_seq', 'artwork_assignment_events_id_seq',
      'artwork_reviewed_policies_id_seq', 'artwork_lifecycle_events_id_seq'
    )) OR has_sequence_privilege(current_user, seq.oid, 'SELECT,UPDATE') THEN
      RAISE EXCEPTION 'Unexpected sequence privilege on public.%', seq.relname;
    END IF;
  END LOOP;
  RAISE NOTICE 'beerpassport_artwork_admin privilege verification passed';
END
$verify$;
