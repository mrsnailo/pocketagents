-- Client message id: generated once per owner send by the app/CLI and carried
-- in chat.send. A repeat of the same id in the same session (double tap,
-- resend after a reconnect) is recognised and never starts a second turn.
ALTER TABLE messages ADD COLUMN client_message_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_id
  ON messages(session_id, client_message_id) WHERE client_message_id IS NOT NULL;
