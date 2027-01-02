-- Synthetic data only. Also used before upgrading the previous schema.
INSERT INTO users (id, uid, age, email, user_name, private) VALUES
  (9101, 'rehearsal-owner', 30, 'owner@example.invalid', 'rehearsal-owner', true),
  (9102, 'rehearsal-admin', 30, 'admin@example.invalid', 'rehearsal-admin', false),
  (9103, 'rehearsal-stranger', 30, 'stranger@example.invalid', 'rehearsal-stranger', false);
INSERT INTO collections (id, name, difficulty, description) VALUES
  (9101, 'Rehearsal collection', 1, 'Synthetic history');
INSERT INTO user_badges (id, user_id, collection_id, earned, progress, earned_at)
VALUES (9101, 9101, 9101, true, 1, '2025-01-01 00:00:00');
INSERT INTO notifications (user_id, type, message)
VALUES (9101, 'FOLLOW_REQUEST', 'Synthetic follow request');
INSERT INTO admin_access_grants (uid, granted_by_uid) VALUES ('rehearsal-admin', 'rehearsal-owner');
INSERT INTO follow_requests (requester_id, target_id) VALUES (9103, 9101);
