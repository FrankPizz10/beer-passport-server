-- Batch 3: canonical owned-artwork data foundation.
-- Additive only. No existing table, row, resolver, or API field changes.
-- beverage_images / image_review_events (historical photo record),
-- collections, collection_beers, and user_badges are untouched.
-- Contract: beer-passport-project product/redesign/
-- Digital_Artwork_Mapping_Contract.md sections 2 and 5.3.
--
-- Storage references are provider-neutral opaque keys; no bucket, CDN,
-- delivery URL, or processing assumption is baked in.

CREATE TABLE "artwork_assets" (
    "id" SERIAL NOT NULL,
    "role" VARCHAR(32) NOT NULL,
    "title" VARCHAR(255) NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
    "provenance_source_kind" VARCHAR(50) NOT NULL DEFAULT '',
    "provenance_source_ref" VARCHAR(1024) NOT NULL DEFAULT '',
    "rights_status" VARCHAR(20) NOT NULL DEFAULT 'unknown',
    "created_by_uid" VARCHAR(128),
    "reviewed_by_uid" VARCHAR(128),
    "created_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_assets_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_assets_id_role_key" UNIQUE ("id", "role"),
    CONSTRAINT "artwork_assets_role_check"
        CHECK ("role" IN ('scene', 'glassware', 'collection_stamp',
                          'passport', 'icon', 'screen_art')),
    CONSTRAINT "artwork_assets_status_check"
        CHECK ("status" IN ('draft', 'approved', 'retired')),
    CONSTRAINT "artwork_assets_rights_check"
        CHECK ("rights_status" IN ('unknown', 'owned', 'licensed',
                                   'restricted'))
);

CREATE INDEX "artwork_assets_role_status_idx"
    ON "artwork_assets" ("role", "status");

CREATE TABLE "artwork_versions" (
    "id" SERIAL NOT NULL,
    "asset_id" INTEGER NOT NULL,
    "version_number" INTEGER NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
    "master_storage_ref" VARCHAR(1024) NOT NULL DEFAULT '',
    "master_sha256" VARCHAR(64) NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "alpha_channel" BOOLEAN NOT NULL DEFAULT false,
    "created_by_uid" VARCHAR(128),
    "reviewed_by_uid" VARCHAR(128),
    "created_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_versions_asset_number_key"
        UNIQUE ("asset_id", "version_number"),
    CONSTRAINT "artwork_versions_id_asset_key" UNIQUE ("id", "asset_id"),
    CONSTRAINT "artwork_versions_status_check"
        CHECK ("status" IN ('draft', 'approved', 'superseded', 'retired')),
    CONSTRAINT "artwork_versions_sha256_check"
        CHECK ("master_sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "artwork_versions_dimensions_check"
        CHECK ("width" > 0 AND "height" > 0 AND "version_number" > 0)
);

CREATE INDEX "artwork_versions_asset_status_idx"
    ON "artwork_versions" ("asset_id", "status");

ALTER TABLE "artwork_versions"
    ADD CONSTRAINT "fk_artwork_versions_asset_id"
    FOREIGN KEY ("asset_id") REFERENCES "artwork_assets" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE "artwork_variants" (
    "id" SERIAL NOT NULL,
    "version_id" INTEGER NOT NULL,
    "variant" VARCHAR(20) NOT NULL,
    "master_storage_ref" VARCHAR(1024) NOT NULL DEFAULT '',
    "master_sha256" VARCHAR(64) NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "alpha_channel" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_variants_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_variants_version_variant_key"
        UNIQUE ("version_id", "variant"),
    CONSTRAINT "artwork_variants_id_version_key"
        UNIQUE ("id", "version_id"),
    CONSTRAINT "artwork_variants_variant_check"
        CHECK ("variant" IN ('day', 'night', 'transparent', 'other')),
    CONSTRAINT "artwork_variants_sha256_check"
        CHECK ("master_sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "artwork_variants_dimensions_check"
        CHECK ("width" > 0 AND "height" > 0)
);

ALTER TABLE "artwork_variants"
    ADD CONSTRAINT "fk_artwork_variants_version_id"
    FOREIGN KEY ("version_id") REFERENCES "artwork_versions" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE "artwork_derivatives" (
    "id" SERIAL NOT NULL,
    "variant_id" INTEGER NOT NULL,
    "slot_class" VARCHAR(64) NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "format" VARCHAR(20) NOT NULL,
    "byte_size" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "storage_ref" VARCHAR(1024) NOT NULL DEFAULT '',
    "created_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_derivatives_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_derivatives_variant_slot_width_key"
        UNIQUE ("variant_id", "slot_class", "width"),
    CONSTRAINT "artwork_derivatives_sha256_check"
        CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "artwork_derivatives_dimensions_check"
        CHECK ("width" > 0 AND "height" > 0 AND "byte_size" >= 0)
);

ALTER TABLE "artwork_derivatives"
    ADD CONSTRAINT "fk_artwork_derivatives_variant_id"
    FOREIGN KEY ("variant_id") REFERENCES "artwork_variants" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE "artwork_assignments" (
    "id" SERIAL NOT NULL,
    "role" VARCHAR(32) NOT NULL,
    "beer_id" INTEGER,
    "style_id" INTEGER,
    "category_id" INTEGER,
    "brewery_id" INTEGER,
    "collection_id" INTEGER,
    "global_slot" VARCHAR(64),
    "asset_id" INTEGER NOT NULL,
    "version_id" INTEGER NOT NULL,
    "status" VARCHAR(20) NOT NULL DEFAULT 'draft',
    "placement" JSONB NOT NULL DEFAULT '{}',
    "exception_reason" VARCHAR(1024),
    "created_by_uid" VARCHAR(128),
    "published_by_uid" VARCHAR(128),
    "created_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_assignments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_assignments_status_check"
        CHECK ("status" IN ('draft', 'published', 'retired')),
    CONSTRAINT "artwork_assignments_placement_check"
        CHECK (jsonb_typeof("placement") = 'object'),
    -- Exactly one target.
    CONSTRAINT "artwork_assignments_one_target_check"
        CHECK (num_nonnulls("beer_id", "style_id", "category_id",
                            "brewery_id", "collection_id",
                            "global_slot") = 1),
    -- Target-role validity (contract section 1.2). The global generic
    -- stamp slot is the only global target valid for collection_stamp;
    -- brewery targets take scene only and stay out of the beer chain.
    CONSTRAINT "artwork_assignments_target_role_check"
        CHECK (COALESCE((
            ("beer_id" IS NOT NULL
                AND "role" IN ('scene', 'glassware'))
            OR ("style_id" IS NOT NULL
                AND "role" IN ('scene', 'glassware'))
            OR ("category_id" IS NOT NULL
                AND "role" IN ('scene', 'glassware'))
            OR ("brewery_id" IS NOT NULL AND "role" = 'scene')
            OR ("collection_id" IS NOT NULL
                AND "role" IN ('scene', 'collection_stamp'))
            OR ("global_slot" = 'global.stamp.generic'
                AND "role" = 'collection_stamp')
            OR ("global_slot" = 'global.scene.default'
                AND "role" = 'scene')
            OR ("global_slot" = 'global.glassware.default'
                AND "role" = 'glassware')
            OR ("global_slot" = 'home.hero' AND "role" = 'scene')
            OR ("global_slot" = 'passport.cover' AND "role" = 'passport')
            OR ("global_slot" = 'app.icon' AND "role" = 'icon')
            OR ("global_slot" IN ('app.splash', 'screen.empty_state',
                                  'screen.recovery')
                AND "role" = 'screen_art')
        ), false))
);

CREATE INDEX "artwork_assignments_beer_idx"
    ON "artwork_assignments" ("beer_id", "role", "status");
CREATE INDEX "artwork_assignments_style_idx"
    ON "artwork_assignments" ("style_id", "role", "status");
CREATE INDEX "artwork_assignments_category_idx"
    ON "artwork_assignments" ("category_id", "role", "status");
CREATE INDEX "artwork_assignments_brewery_idx"
    ON "artwork_assignments" ("brewery_id", "role", "status");
CREATE INDEX "artwork_assignments_collection_idx"
    ON "artwork_assignments" ("collection_id", "role", "status");
CREATE INDEX "artwork_assignments_global_idx"
    ON "artwork_assignments" ("global_slot", "role", "status");
CREATE INDEX "artwork_assignments_asset_idx"
    ON "artwork_assignments" ("asset_id", "status");
CREATE INDEX "artwork_assignments_version_idx"
    ON "artwork_assignments" ("version_id", "status");

-- One published assignment per (target, role). These partial unique
-- indexes are also the concurrency arbiter for simultaneous first
-- publications: exactly one transaction commits.
CREATE UNIQUE INDEX "artwork_assignments_published_beer_key"
    ON "artwork_assignments" ("beer_id", "role")
    WHERE "status" = 'published' AND "beer_id" IS NOT NULL;
CREATE UNIQUE INDEX "artwork_assignments_published_style_key"
    ON "artwork_assignments" ("style_id", "role")
    WHERE "status" = 'published' AND "style_id" IS NOT NULL;
CREATE UNIQUE INDEX "artwork_assignments_published_category_key"
    ON "artwork_assignments" ("category_id", "role")
    WHERE "status" = 'published' AND "category_id" IS NOT NULL;
CREATE UNIQUE INDEX "artwork_assignments_published_brewery_key"
    ON "artwork_assignments" ("brewery_id", "role")
    WHERE "status" = 'published' AND "brewery_id" IS NOT NULL;
CREATE UNIQUE INDEX "artwork_assignments_published_collection_key"
    ON "artwork_assignments" ("collection_id", "role")
    WHERE "status" = 'published' AND "collection_id" IS NOT NULL;
CREATE UNIQUE INDEX "artwork_assignments_published_global_key"
    ON "artwork_assignments" ("global_slot", "role")
    WHERE "status" = 'published' AND "global_slot" IS NOT NULL;

-- Stamp uniqueness spans collection designations and the global
-- generic slot: a stamp asset may be published in exactly one place.
CREATE UNIQUE INDEX "artwork_assignments_published_stamp_asset_key"
    ON "artwork_assignments" ("asset_id")
    WHERE "status" = 'published' AND "role" = 'collection_stamp';

-- Ownership and role compatibility as composite foreign keys: the
-- assignment's role always equals its asset's role, and its version
-- always belongs to its asset.
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_asset_role"
    FOREIGN KEY ("asset_id", "role")
    REFERENCES "artwork_assets" ("id", "role")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_version_asset"
    FOREIGN KEY ("version_id", "asset_id")
    REFERENCES "artwork_versions" ("id", "asset_id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_beer_id"
    FOREIGN KEY ("beer_id") REFERENCES "beers" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_style_id"
    FOREIGN KEY ("style_id") REFERENCES "styles" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_category_id"
    FOREIGN KEY ("category_id") REFERENCES "categories" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_brewery_id"
    FOREIGN KEY ("brewery_id") REFERENCES "breweries" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;
ALTER TABLE "artwork_assignments"
    ADD CONSTRAINT "fk_artwork_assignments_collection_id"
    FOREIGN KEY ("collection_id") REFERENCES "collections" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE "artwork_assignment_events" (
    "id" SERIAL NOT NULL,
    "assignment_id" INTEGER NOT NULL,
    "event" VARCHAR(32) NOT NULL,
    "actor_uid" VARCHAR(128),
    "previous_version_id" INTEGER,
    "new_version_id" INTEGER,
    "note" VARCHAR(1024),
    "created_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_assignment_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_assignment_events_event_check"
        CHECK ("event" IN ('created', 'published', 'retired',
                           'rolled_back', 'placement_changed',
                           'exception_recorded'))
);

CREATE INDEX "artwork_assignment_events_assignment_idx"
    ON "artwork_assignment_events" ("assignment_id", "created_at");

ALTER TABLE "artwork_assignment_events"
    ADD CONSTRAINT "fk_artwork_assignment_events_assignment_id"
    FOREIGN KEY ("assignment_id") REFERENCES "artwork_assignments" ("id")
    ON DELETE RESTRICT ON UPDATE NO ACTION;

CREATE TABLE "artwork_revision" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "revision" BIGINT NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artwork_revision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "artwork_revision_singleton_check" CHECK ("id" = 1),
    CONSTRAINT "artwork_revision_nonnegative_check"
        CHECK ("revision" >= 0)
);

INSERT INTO "artwork_revision" ("id", "revision") VALUES (1, 0);
