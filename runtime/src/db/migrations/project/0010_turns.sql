-- R2 TurnEngine (runtime/src/chat/turn-engine.ts).
--
-- turns: one row per chat turn while it runs and after. A row still `running` when the runtime
-- starts belongs to a turn the runtime lost; a recent one is resumed (`resumed`), an older one
-- is marked `interrupted`. `request_json` holds what is needed to start it again (agent, route,
-- forced skill), never message text or keys.
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turns_status ON turns(status);

-- turn_events: every frame a turn sent, stored before any socket received it, keyed by the
-- bridge's frame sequence so a socket can replay what it missed. Kept one hour after the turn.
CREATE TABLE IF NOT EXISTS turn_events (
  seq INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_events_turn ON turn_events(turn_id);
