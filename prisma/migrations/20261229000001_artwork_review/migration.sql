CREATE TABLE artwork_reviewed_policies (
  id SERIAL PRIMARY KEY,
  sha256 VARCHAR(64) NOT NULL UNIQUE CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  document TEXT NOT NULL,
  registered_by VARCHAR(128) NOT NULL,
  created_at TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE artwork_versions ADD COLUMN policy_id INTEGER
  REFERENCES artwork_reviewed_policies(id) ON DELETE RESTRICT ON UPDATE NO ACTION;
CREATE TABLE artwork_lifecycle_events (
  id SERIAL PRIMARY KEY,
  asset_id INTEGER,
  version_id INTEGER,
  policy_id INTEGER,
  action VARCHAR(40) NOT NULL,
  from_status VARCHAR(20),
  to_status VARCHAR(20),
  actor_uid VARCHAR(128) NOT NULL,
  created_at TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ON artwork_lifecycle_events(asset_id, created_at);
CREATE INDEX ON artwork_lifecycle_events(version_id, created_at);

CREATE FUNCTION artwork_immutable_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'artwork records are immutable';
END $$;
CREATE TRIGGER artwork_policy_immutable BEFORE UPDATE OR DELETE ON artwork_reviewed_policies
  FOR EACH ROW EXECUTE FUNCTION artwork_immutable_record();
CREATE TRIGGER artwork_lifecycle_append_only BEFORE UPDATE OR DELETE ON artwork_lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION artwork_immutable_record();
CREATE TRIGGER artwork_variant_immutable BEFORE UPDATE OR DELETE ON artwork_variants
  FOR EACH ROW EXECUTE FUNCTION artwork_immutable_record();
CREATE TRIGGER artwork_derivative_immutable BEFORE UPDATE OR DELETE ON artwork_derivatives
  FOR EACH ROW EXECUTE FUNCTION artwork_immutable_record();
CREATE FUNCTION artwork_version_reference_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.asset_id, NEW.version_number, NEW.policy_id, NEW.master_storage_ref,
         NEW.master_sha256, NEW.width, NEW.height, NEW.alpha_channel)
     IS DISTINCT FROM
     ROW(OLD.asset_id, OLD.version_number, OLD.policy_id, OLD.master_storage_ref,
         OLD.master_sha256, OLD.width, OLD.height, OLD.alpha_channel) THEN
    RAISE EXCEPTION 'artwork version references are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artwork_version_reference_immutable BEFORE UPDATE ON artwork_versions
  FOR EACH ROW EXECUTE FUNCTION artwork_version_reference_immutable();
CREATE FUNCTION artwork_require_draft_variant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_id INTEGER; v_status TEXT;
BEGIN
  IF TG_TABLE_NAME = 'artwork_variants' THEN
    v_id := NEW.version_id;
  ELSE
    SELECT version_id INTO v_id FROM artwork_variants WHERE id = NEW.variant_id;
  END IF;
  SELECT status INTO v_status FROM artwork_versions WHERE id = v_id FOR UPDATE;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'artwork version is not draft';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artwork_variant_draft BEFORE INSERT ON artwork_variants
  FOR EACH ROW EXECUTE FUNCTION artwork_require_draft_variant();
CREATE TRIGGER artwork_derivative_draft BEFORE INSERT ON artwork_derivatives
  FOR EACH ROW EXECUTE FUNCTION artwork_require_draft_variant();
CREATE FUNCTION artwork_asset_identity_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.role, NEW.provenance_source_kind, NEW.provenance_source_ref, NEW.rights_status)
    IS DISTINCT FROM ROW(OLD.role, OLD.provenance_source_kind, OLD.provenance_source_ref, OLD.rights_status) THEN
    RAISE EXCEPTION 'artwork asset identity is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artwork_asset_identity BEFORE UPDATE ON artwork_assets
  FOR EACH ROW EXECUTE FUNCTION artwork_asset_identity_immutable();
CREATE FUNCTION artwork_assignment_pin_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.role, NEW.asset_id, NEW.version_id, NEW.beer_id, NEW.style_id, NEW.category_id,
         NEW.brewery_id, NEW.collection_id, NEW.avatar_id, NEW.global_slot)
    IS DISTINCT FROM ROW(OLD.role, OLD.asset_id, OLD.version_id, OLD.beer_id, OLD.style_id,
         OLD.category_id, OLD.brewery_id, OLD.collection_id, OLD.avatar_id, OLD.global_slot) THEN
    RAISE EXCEPTION 'artwork assignment pins are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artwork_assignment_pin BEFORE UPDATE ON artwork_assignments
  FOR EACH ROW EXECUTE FUNCTION artwork_assignment_pin_immutable();
