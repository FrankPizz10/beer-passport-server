-- Run as the database owner after migrations. Set the password separately
-- through the approved protected provisioning process.
BEGIN;
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'beerpassport_artwork_admin') THEN
    CREATE ROLE beerpassport_artwork_admin LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOINHERIT NOREPLICATION NOBYPASSRLS;
  END IF;
END
$role$;
ALTER ROLE beerpassport_artwork_admin LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
  NOINHERIT NOREPLICATION NOBYPASSRLS;
GRANT CONNECT ON DATABASE beerpassport TO beerpassport_artwork_admin;
GRANT USAGE ON SCHEMA public TO beerpassport_artwork_admin;
COMMIT;
