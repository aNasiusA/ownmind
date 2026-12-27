// Optional search by meaning, with embeddings from Cloudflare Workers AI. Off unless CLOUDFLARE_ACCOUNT_ID and
// CLOUDFLARE_API_TOKEN are set, and then nothing here runs and nothing leaves the database.
//
// Memories are written by the MCP tools, the web UI and the Obsidian and Notion syncs (straight to the database), so
// no single place sees every save. Instead each embedding is stored with a hash of the text it was made from, and
// refresh() embeds whatever is missing or out of date. It runs after a save and during a search, so edits from
// anywhere are picked up. If Cloudflare can't be reached, saving still works and search uses words alone.
import type { Pool } from "pg";

const MODEL = "@cf/google/embeddinggemma-2";   // changing it re-embeds everything; its size is in db/schema.sql
const TIMEOUT = 4_000;
const PAUSE = 60_000;       // when Cloudflare is down or refusing, don't make every search wait to find out again
const MAX_FAILURES = 3;     // in a row, before pausing: one slow reply shouldn't cost a minute of better search
const MAX_CHARS = 6_000;    // a synced note can be any length, and the model reads 8,192 tokens

// The title, text and tags, as embedded. Any change to them makes the stored embedding out of date.
const HASH = "md5(concat_ws(E'\\n', coalesce(title, ''), content, tags_text(tags)))";
const STALE = `archived_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM memory_embeddings e WHERE e.memory_id = memories.id AND e.model = $1 AND e.content_hash = ${HASH})`;

// Messages are shown and logged, so they never include what was sent.
// `refused` means trying again soon won't help (allowance used up, bad token).
export class EmbeddingError extends Error {
  refused: boolean;
  constructor(message: string, refused = false) { super(message); this.refused = refused; }
}

type Stale = { id: string; title: string | null; content: string; tags: string[]; hash: string };

export function createEmbeddings(pool: Pool) {
  const account = process.env.CLOUDFLARE_ACCOUNT_ID, token = process.env.CLOUDFLARE_API_TOKEN;
  const enabled = !!(account && token);
  let pausedUntil = 0, failures = 0;

  async function embed(input: string[]): Promise<string[]> {
    let res: Response;
    try {
      res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODEL}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ input }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
    } catch (e) {
      throw new EmbeddingError(`Couldn't reach Cloudflare (${(e as Error).name}).`);
    }
    if (res.status === 429) throw new EmbeddingError("Cloudflare is refusing requests (HTTP 429). The free daily allowance may be used up; it resets at 00:00 UTC.", true);
    if (res.status >= 500) throw new EmbeddingError(`Cloudflare had a problem (HTTP ${res.status}).`);
    if (!res.ok) throw new EmbeddingError(`Cloudflare rejected the request (HTTP ${res.status}). Check the account ID and API token.`, true);
    const body = (await res.json().catch(() => null)) as { result?: { data?: { embedding: number[] }[] } } | null;
    const vectors = body?.result?.data?.map((d) => JSON.stringify(d.embedding)) ?? [];
    if (vectors.length !== input.length) throw new EmbeddingError("Cloudflare sent an unexpected reply.");
    failures = pausedUntil = 0;
    return vectors;
  }

  // Embeds up to `limit` memories that need it, latest first. Returns how many it did.
  async function embedStale(limit: number): Promise<number> {
    const { rows } = await pool.query<Stale>(
      `SELECT id, title, content, tags, ${HASH} AS hash FROM memories WHERE ${STALE} ORDER BY updated_at DESC LIMIT $2`,
      [MODEL, limit]);
    if (!rows.length) return 0;
    const vectors = await embed(rows.map((m) =>
      `title: ${m.title || "none"} | text: ${m.content}\nTopics: ${m.tags.join(", ")}`.slice(0, MAX_CHARS)));
    // The hash is the one read with the text, so a memory edited in the meantime stays out of date and is redone.
    await pool.query(
      `INSERT INTO memory_embeddings (memory_id, model, content_hash, embedding)
       SELECT v.id, $1, v.hash, v.embedding::vector
         FROM unnest($2::bigint[], $3::text[], $4::text[]) AS v(id, hash, embedding) JOIN memories ON memories.id = v.id
       ON CONFLICT (memory_id) DO UPDATE
         SET model = EXCLUDED.model, content_hash = EXCLUDED.content_hash, embedding = EXCLUDED.embedding, embedded_at = now()`,
      [MODEL, rows.map((m) => m.id), rows.map((m) => m.hash), vectors]);
    return rows.length;
  }

  // Runs work that saving and searching can do without: on failure, says why in the log and carries on.
  async function optional<T>(work: () => Promise<T>, otherwise: T): Promise<T> {
    if (!enabled || Date.now() < pausedUntil) return otherwise;
    try {
      return await work();
    } catch (e) {
      const noTable = (e as { code?: string }).code === "42P01";
      if (++failures >= MAX_FAILURES || noTable || (e instanceof EmbeddingError && e.refused)) {
        pausedUntil = Date.now() + PAUSE;
        failures = 0;
      }
      console.error("Search by meaning is unavailable, using words only: " +
        (noTable ? "the database needs an upgrade (npm run setup-db)."
          : e instanceof EmbeddingError ? e.message : `database error ${(e as { code?: string }).code ?? "unknown"}.`));
      return otherwise;
    }
  }

  return {
    enabled,
    /** Embeds a few new or changed memories. Never throws. */
    refresh: (limit = 5) => optional(() => embedStale(limit), 0),
    /** Turns searches into vectors (as Postgres literals) and looks them up. Finds nothing if off or unavailable. Never throws. */
    search: <T>(texts: string[], lookUp: (vectors: string[]) => Promise<T[]>) =>
      optional(async () => lookUp(await embed(texts.map((q) => `task: search result | query: ${q}`))), [] as T[]),
    /** For `ownmind embeddings fill`: a bigger batch, which throws so the CLI can say what went wrong. */
    fill: () => embedStale(24),
    async status() {
      const { rows: [r] } = await pool.query<{ total: number; waiting: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE ${STALE})::int AS waiting FROM memories WHERE archived_at IS NULL`, [MODEL]);
      return { enabled, model: MODEL, total: r.total, embedded: r.total - r.waiting };
    },
  };
}
