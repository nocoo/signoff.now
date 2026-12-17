ALTER TABLE ai_settings ADD COLUMN mode TEXT NOT NULL DEFAULT 'api_key' CHECK(mode IN ('api_key', 'magpie'));
ALTER TABLE ai_settings ADD COLUMN magpie_url TEXT NOT NULL DEFAULT 'http://127.0.0.1:3425';
ALTER TABLE ai_settings ADD COLUMN magpie_group TEXT NOT NULL DEFAULT 'typesafe/jev-latest';
