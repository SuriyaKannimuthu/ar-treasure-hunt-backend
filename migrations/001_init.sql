CREATE TABLE hunts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  current_content_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE pois (
  id TEXT PRIMARY KEY,
  hunt_id TEXT NOT NULL REFERENCES hunts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  latitude REAL NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude REAL NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  metadata TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX pois_hunt ON pois(hunt_id);

CREATE TABLE treasures (
  id TEXT PRIMARY KEY,
  poi_id TEXT NOT NULL REFERENCES pois(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  points INTEGER NOT NULL CHECK (points > 0),
  clue TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX treasures_poi ON treasures(poi_id);

CREATE TABLE content_versions (
  hunt_id TEXT NOT NULL REFERENCES hunts(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK (version > 0),
  snapshot TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (hunt_id, version)
) STRICT;

-- A version already issued to a client must never change meaning.
CREATE TRIGGER content_versions_no_update BEFORE UPDATE ON content_versions
BEGIN SELECT RAISE(ABORT, 'content versions are immutable'); END;
CREATE TRIGGER content_versions_no_delete BEFORE DELETE ON content_versions
BEGIN SELECT RAISE(ABORT, 'content versions are immutable'); END;

CREATE TABLE players (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE check_ins (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
  hunt_id TEXT NOT NULL REFERENCES hunts(id) ON DELETE RESTRICT,
  poi_id TEXT NOT NULL REFERENCES pois(id) ON DELETE RESTRICT,
  latitude REAL,
  longitude REAL,
  checked_in_at TEXT NOT NULL
) STRICT;
CREATE INDEX check_ins_player ON check_ins(player_id, poi_id);

-- The two UNIQUE constraints are the final guard against double scoring.
CREATE TABLE claims (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
  hunt_id TEXT NOT NULL REFERENCES hunts(id) ON DELETE RESTRICT,
  treasure_id TEXT NOT NULL REFERENCES treasures(id) ON DELETE RESTRICT,
  check_in_id TEXT NOT NULL REFERENCES check_ins(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL,
  content_version INTEGER NOT NULL,
  points_awarded INTEGER NOT NULL CHECK (points_awarded > 0),
  created_at TEXT NOT NULL,
  UNIQUE (player_id, treasure_id),
  UNIQUE (player_id, idempotency_key)
) STRICT;
CREATE INDEX claims_leaderboard ON claims(hunt_id, player_id, points_awarded);

CREATE TABLE photo_uploads (
  id TEXT PRIMARY KEY,
  player_id TEXT NOT NULL REFERENCES players(id) ON DELETE RESTRICT,
  claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE RESTRICT,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  expected_size INTEGER NOT NULL CHECK (expected_size > 0),
  part_size INTEGER NOT NULL CHECK (part_size > 0),
  total_parts INTEGER NOT NULL CHECK (total_parts > 0),
  sha256 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'completed', 'cancelled', 'rejected', 'expired')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
) STRICT;
-- Restarting the same photo for the same claim resumes instead of duplicating it.
CREATE UNIQUE INDEX photo_uploads_live ON photo_uploads(claim_id, sha256)
  WHERE status IN ('pending', 'completed');
CREATE INDEX photo_uploads_status ON photo_uploads(status, updated_at);

CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL REFERENCES photo_uploads(id) ON DELETE CASCADE,
  part_number INTEGER NOT NULL CHECK (part_number > 0),
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, part_number)
) STRICT;
