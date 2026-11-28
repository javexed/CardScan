CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, set_name TEXT, number TEXT,
  image_small TEXT, data JSONB, updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS collection (
  id SERIAL PRIMARY KEY, user_id TEXT NOT NULL DEFAULT 'me',
  card_id TEXT NOT NULL REFERENCES cards(id),
  variant TEXT NOT NULL DEFAULT 'normal', condition TEXT NOT NULL DEFAULT 'NM',
  qty INT NOT NULL DEFAULT 1, added_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS price_history (
  id SERIAL PRIMARY KEY, card_id TEXT NOT NULL REFERENCES cards(id),
  variant TEXT NOT NULL, market NUMERIC(10,2), taken_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS last_scan (
  id text PRIMARY KEY DEFAULT 'me',
  results jsonb,
  image text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS grid text;
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS progress text;

CREATE TABLE IF NOT EXISTS photos (
  id SERIAL PRIMARY KEY, hash TEXT NOT NULL, image TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS photo_id int;
ALTER TABLE collection ADD COLUMN IF NOT EXISTS photo_id int;
ALTER TABLE collection ADD COLUMN IF NOT EXISTS tile int;   -- which spot of the photo the card came from

-- Photo library + scan queue
ALTER TABLE photos ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'done';
ALTER TABLE photos ADD COLUMN IF NOT EXISTS results jsonb;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS grid text;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS error text;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS progress text;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS started_at timestamptz;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE photos ADD COLUMN IF NOT EXISTS orig_image text;   -- untouched upload; image = cropped/straightened working copy
UPDATE photos p SET results = l.results, grid = l.grid FROM last_scan l WHERE l.photo_id = p.id AND p.results IS NULL AND l.results IS NOT NULL;

-- Performance and accuracy history (survives deploys)
CREATE TABLE IF NOT EXISTS events (
  id SERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT now(), kind TEXT NOT NULL, ms INT, data JSONB
);
CREATE INDEX IF NOT EXISTS events_kind_at ON events (kind, at);

-- Every card candidate ever seen, so a card-data outage can't block a comparison
CREATE TABLE IF NOT EXISTS card_cache (id TEXT PRIMARY KEY, data JSONB NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now());

-- Official card scans never change: kept forever, fetched once
CREATE TABLE IF NOT EXISTS ref_images (url TEXT PRIMARY KEY, data BYTEA NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now());

-- Admin-area overrides (Ollama endpoint, model)
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
ALTER TABLE photos ADD COLUMN IF NOT EXISTS lang TEXT NOT NULL DEFAULT 'en';

ALTER TABLE photos ADD COLUMN IF NOT EXISTS pct REAL;
ALTER TABLE last_scan ADD COLUMN IF NOT EXISTS pct REAL;
