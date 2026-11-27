CREATE TABLE IF NOT EXISTS clips (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  content TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_clips_room ON clips (room_id, updated_at);

-- Starred items are exempt from the 30-day auto-delete.
CREATE TABLE IF NOT EXISTS stars (
  room_id TEXT NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('clip', 'file')),
  item_id TEXT NOT NULL,
  PRIMARY KEY (room_id, item_type, item_id)
);
