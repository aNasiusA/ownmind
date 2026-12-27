-- OwnMind schema. Safe to run more than once.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- array_to_string is only STABLE; tags are plain text, so this wrapper is safe to mark IMMUTABLE.
CREATE OR REPLACE FUNCTION tags_text(text[]) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT array_to_string($1, ' ') $$;

CREATE TABLE IF NOT EXISTS memories (
  id          bigserial PRIMARY KEY,
  title       text,                                       -- short name; the note name in Obsidian
  content     text        NOT NULL,
  category    text        NOT NULL DEFAULT 'fact'
              CHECK (category IN ('user','preference','feedback','project','reference','fact')),
  tags        text[]      NOT NULL DEFAULT '{}',
  source      text        NOT NULL DEFAULT 'unknown',     -- which AI tool saved it
  importance  smallint    NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,                                -- "forget" archives instead of deleting
  search      tsvector GENERATED ALWAYS AS (
                setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
                setweight(to_tsvector('english', content), 'A') ||
                setweight(to_tsvector('simple', tags_text(tags)), 'B')
              ) STORED
);

-- upgrades from earlier versions
ALTER TABLE memories ADD COLUMN IF NOT EXISTS title text;
DO $$
BEGIN
  -- v1.2: titles become searchable (rebuild the generated search column if it predates them)
  IF position('title' IN (
       SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d
         JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
        WHERE a.attrelid = 'memories'::regclass AND a.attname = 'search')) = 0 THEN
    ALTER TABLE memories DROP COLUMN search;
    ALTER TABLE memories ADD COLUMN search tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
      setweight(to_tsvector('english', content), 'A') ||
      setweight(to_tsvector('simple', tags_text(tags)), 'B')
    ) STORED;
  END IF;
END $$;

-- v1.6: provenance (did the user say it, or did an AI work it out?) and why a memory was archived.
-- The first run backfills provenance: feedback, preferences and importance-5 memories become stated.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'memories' AND column_name = 'provenance') THEN
    ALTER TABLE memories ADD COLUMN provenance text NOT NULL DEFAULT 'inferred'
      CHECK (provenance IN ('stated', 'inferred'));
    UPDATE memories SET provenance = 'stated'
     WHERE category IN ('feedback', 'preference') OR importance = 5;
  END IF;
END $$;
ALTER TABLE memories ADD COLUMN IF NOT EXISTS archive_reason text;

-- v1.6: conflicts between two memories, settled in the web UI's Review screen (or automatically).
CREATE TABLE IF NOT EXISTS conflicts (
  id          bigserial PRIMARY KEY,
  existing_id bigint      NOT NULL REFERENCES memories (id),   -- the memory that was there first
  newer_id    bigint      NOT NULL REFERENCES memories (id),   -- the one that contradicts it
  reason      text,                                            -- why it needs a person, e.g. "preferences always come to you"
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by text        CHECK (resolved_by IN ('you', 'auto')),
  resolution  text        CHECK (resolution IN ('keep_existing', 'use_newer', 'keep_both', 'merged'))
);

-- v2.1: what both memories said when the conflict was settled, for Review's before-and-after page
-- (a merge rewrites the first memory, so its old text would be lost otherwise).
ALTER TABLE conflicts ADD COLUMN IF NOT EXISTS existing_content text;
ALTER TABLE conflicts ADD COLUMN IF NOT EXISTS newer_content text;

-- v1.6: small server settings, e.g. the web UI password set with `ownmind ui password` (scrypt hash, never plain text).
CREATE TABLE IF NOT EXISTS settings (
  key        text PRIMARY KEY,
  value      text        NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conflicts_open_idx ON conflicts (created_at) WHERE resolved_at IS NULL;

CREATE INDEX IF NOT EXISTS memories_search_idx ON memories USING gin (search);
CREATE INDEX IF NOT EXISTS memories_trgm_idx   ON memories USING gin (content gin_trgm_ops);
CREATE INDEX IF NOT EXISTS memories_tags_idx   ON memories USING gin (tags);
CREATE INDEX IF NOT EXISTS memories_live_idx   ON memories (category, importance DESC) WHERE archived_at IS NULL;

-- Search by meaning (optional, see src/embeddings.ts). Stays empty unless embeddings are turned on. In its own table
-- so the Obsidian and Notion syncs' login can't touch it. content_hash is the text the embedding was made from:
-- when it no longer matches the memory, the server makes a new one.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id    bigint      PRIMARY KEY REFERENCES memories (id) ON DELETE CASCADE,
  model        text        NOT NULL,
  content_hash text        NOT NULL,
  embedding    vector(768) NOT NULL,
  embedded_at  timestamptz NOT NULL DEFAULT now()
);
