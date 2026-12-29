-- D4c.1: stable curated identities, versioned through artwork assignments.
-- No artwork is ingested or published and no existing profile is selected.
CREATE TABLE "avatar_catalog" (
    "id" VARCHAR(5) NOT NULL,
    CONSTRAINT "avatar_catalog_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "avatar_catalog_approved_id_check"
        CHECK ("id" ~ '^AV-(0[1-9]|1[0-3])$')
);

INSERT INTO "avatar_catalog" ("id") VALUES
    ('AV-01'), ('AV-02'), ('AV-03'), ('AV-04'), ('AV-05'),
    ('AV-06'), ('AV-07'), ('AV-08'), ('AV-09'), ('AV-10'),
    ('AV-11'), ('AV-12'), ('AV-13');

ALTER TABLE "artwork_assets" DROP CONSTRAINT "artwork_assets_role_check";
ALTER TABLE "artwork_assets" ADD CONSTRAINT "artwork_assets_role_check"
    CHECK ("role" IN ('scene', 'glassware', 'collection_stamp',
                      'passport', 'icon', 'screen_art', 'avatar'));

ALTER TABLE "artwork_assignments" ADD COLUMN "avatar_id" VARCHAR(5);
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_avatar_id"
    FOREIGN KEY ("avatar_id") REFERENCES "avatar_catalog" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "artwork_assignments"
    DROP CONSTRAINT "artwork_assignments_one_target_check",
    DROP CONSTRAINT "artwork_assignments_target_role_check";
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "artwork_assignments_one_target_check"
        CHECK (num_nonnulls("beer_id", "style_id", "category_id",
                            "brewery_id", "collection_id", "global_slot",
                            "avatar_id") = 1),
    ADD CONSTRAINT "artwork_assignments_target_role_check"
        CHECK (COALESCE((
            ("beer_id" IS NOT NULL AND "role" IN ('scene', 'glassware'))
            OR ("style_id" IS NOT NULL AND "role" IN ('scene', 'glassware'))
            OR ("category_id" IS NOT NULL AND "role" IN ('scene', 'glassware'))
            OR ("brewery_id" IS NOT NULL AND "role" = 'scene')
            OR ("collection_id" IS NOT NULL AND "role" IN ('scene', 'collection_stamp'))
            OR ("avatar_id" IS NOT NULL AND "role" = 'avatar')
            OR ("global_slot" = 'global.stamp.generic' AND "role" = 'collection_stamp')
            OR ("global_slot" = 'global.scene.default' AND "role" = 'scene')
            OR ("global_slot" = 'global.glassware.default' AND "role" = 'glassware')
            OR ("global_slot" = 'home.hero' AND "role" = 'scene')
            OR ("global_slot" = 'passport.cover' AND "role" = 'passport')
            OR ("global_slot" = 'app.icon' AND "role" = 'icon')
            OR ("global_slot" IN ('app.splash', 'screen.empty_state', 'screen.recovery')
                AND "role" = 'screen_art')
        ), false));

CREATE INDEX "artwork_assignments_avatar_idx"
    ON "artwork_assignments" ("avatar_id", "role", "status");
CREATE UNIQUE INDEX "artwork_assignments_published_avatar_key"
    ON "artwork_assignments" ("avatar_id", "role")
    WHERE "status" = 'published' AND "avatar_id" IS NOT NULL;

ALTER TABLE "users" ADD COLUMN "avatar_id" VARCHAR(5);
ALTER TABLE "users" ADD CONSTRAINT "fk_users_avatar_id"
    FOREIGN KEY ("avatar_id") REFERENCES "avatar_catalog" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
CREATE INDEX "users_avatar_id_idx" ON "users" ("avatar_id");

-- Only a published catalog entry can be newly selected. Lock the pin
-- against concurrent retirement while the selection is written. Clearing
-- and unrelated profile updates remain possible even if a pin is retired.
-- The API runtime has no artwork writer/read grants. Execute this narrow
-- integrity check as the migration owner with a fixed search path.
CREATE FUNCTION "check_user_avatar_selection"() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
    IF NEW."avatar_id" IS NULL THEN
        RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW."avatar_id" IS NOT DISTINCT FROM OLD."avatar_id" THEN
            RETURN NEW;
        END IF;
    END IF;
    PERFORM 1 FROM public."artwork_assignments"
      WHERE "avatar_id" = NEW."avatar_id"
        AND "role" = 'avatar' AND "status" = 'published'
      FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Avatar must have a published artwork assignment'
            USING ERRCODE = '23514', CONSTRAINT = 'users_avatar_published_check';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "users_avatar_published_check"
    BEFORE INSERT OR UPDATE OF "avatar_id" ON "users"
    FOR EACH ROW EXECUTE FUNCTION "check_user_avatar_selection"();
