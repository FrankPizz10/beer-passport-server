-- Dedicated artwork administration connection. Apply as database owner.
BEGIN;
REVOKE ALL ON DATABASE beerpassport FROM beerpassport_artwork_admin;
GRANT CONNECT ON DATABASE beerpassport TO beerpassport_artwork_admin;
REVOKE ALL ON SCHEMA public FROM beerpassport_artwork_admin;
GRANT USAGE ON SCHEMA public TO beerpassport_artwork_admin;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM beerpassport_artwork_admin;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM beerpassport_artwork_admin;

-- Authentication needs only identity and current grants.
GRANT SELECT (id, uid) ON public.users TO beerpassport_artwork_admin;
GRANT SELECT (uid) ON public.admin_access_grants TO beerpassport_artwork_admin;
GRANT SELECT ON TABLE public.beers, public.styles, public.categories,
  public.breweries, public.collections, public.avatar_catalog TO beerpassport_artwork_admin;

-- Immutable records and audit events are append-only for this role.
GRANT SELECT, INSERT, UPDATE ON TABLE public.artwork_assets, public.artwork_versions,
  public.artwork_assignments TO beerpassport_artwork_admin;
GRANT SELECT, INSERT ON TABLE public.artwork_variants, public.artwork_derivatives,
  public.artwork_assignment_events, public.artwork_reviewed_policies,
  public.artwork_lifecycle_events TO beerpassport_artwork_admin;
GRANT SELECT, UPDATE ON TABLE public.artwork_revision TO beerpassport_artwork_admin;

DO $sequences$
DECLARE
  table_name text;
  sequence_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'artwork_assets', 'artwork_versions', 'artwork_assignments', 'artwork_variants',
    'artwork_derivatives', 'artwork_assignment_events', 'artwork_reviewed_policies',
    'artwork_lifecycle_events'
  ] LOOP
    sequence_name := pg_get_serial_sequence(format('public.%I', table_name), 'id');
    IF sequence_name IS NULL THEN RAISE EXCEPTION 'Missing artwork sequence'; END IF;
    EXECUTE format('GRANT USAGE ON SEQUENCE %s TO beerpassport_artwork_admin', sequence_name);
  END LOOP;
END
$sequences$;
COMMIT;
