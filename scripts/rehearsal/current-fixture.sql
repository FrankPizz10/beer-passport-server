-- Published style artwork with a day variant. The resolver must inherit it
-- for the beer and use the day variant at night. All references are synthetic.
INSERT INTO artwork_assets (id, role, title, status, rights_status)
VALUES (9301, 'scene', 'Synthetic style scene', 'approved', 'owned');
INSERT INTO artwork_versions (id, asset_id, version_number, master_sha256, width, height)
VALUES (9301, 9301, 1, repeat('a', 64), 100, 100);
INSERT INTO artwork_variants (id, version_id, variant, master_sha256, width, height)
VALUES (9301, 9301, 'day', repeat('a', 64), 100, 100);
INSERT INTO artwork_derivatives (variant_id, slot_class, width, height, format, byte_size, sha256, storage_ref)
VALUES (9301, 'card', 100, 100, 'png', 10, repeat('b', 64),
  'artwork/assets/9301/versions/9301/derivatives/day/card/100/' || repeat('b', 64));
UPDATE artwork_versions SET status = 'approved' WHERE id = 9301;
INSERT INTO artwork_assignments (role, style_id, asset_id, version_id, status)
VALUES ('scene', 9201, 9301, 9301, 'published');
