-- Synthetic data only. Also used before upgrading the previous schema.
INSERT INTO users (id, uid, age, email, user_name, private) VALUES
  (9101, 'rehearsal-owner', 30, 'owner@example.invalid', 'rehearsal-owner', true),
  (9102, 'rehearsal-admin', 30, 'admin@example.invalid', 'rehearsal-admin', false),
  (9103, 'rehearsal-stranger', 30, 'stranger@example.invalid', 'rehearsal-stranger', false),
  (9104, 'rehearsal-friend', 30, 'friend@example.invalid', 'rehearsal-friend', false);
INSERT INTO collections (id, name, difficulty, description) VALUES
  (9101, 'Rehearsal collection', 1, 'Synthetic history');
INSERT INTO user_badges (id, user_id, collection_id, earned, progress, earned_at)
VALUES (9101, 9101, 9101, true, 1, '2025-01-01 00:00:00');
INSERT INTO notifications (user_id, type, message)
VALUES (9101, 'FOLLOW_REQUEST', 'Synthetic follow request');
INSERT INTO admin_access_grants (uid, granted_by_uid) VALUES ('rehearsal-admin', 'rehearsal-owner');
INSERT INTO follow_requests (requester_id, target_id) VALUES (9103, 9101);
INSERT INTO friends (user_1, user_2) VALUES (9101, 9104);
INSERT INTO categories (id, cat_name) VALUES (9201, 'Synthetic category');
INSERT INTO styles (id, cat_id, style_name) VALUES (9201, 9201, 'Synthetic style');
INSERT INTO beers (id, name, cat_id, style_id) VALUES (9201, 'Synthetic beer', 9201, 9201),
  (9202, 'Synthetic fallback beer', NULL, NULL);
INSERT INTO beverage_images (id, beverage_id) VALUES (9201, 9201), (9202, 9201), (9203, 9201), (9204, 9201);
