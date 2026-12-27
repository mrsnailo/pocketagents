-- Who named the chat: 'auto' (cut from the first message, may still be replaced
-- by a model-written name), 'model' (written by the model after the first
-- exchange) or 'manual' (the owner renamed it; never replaced). NULL = chats
-- from before this column, left as they are.
ALTER TABLE sessions ADD COLUMN title_source TEXT;
