// OwnMind: one long-term memory MCP server every AI tool can read from and write to.
import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { attachDatabasePool } from "@neon/functions";
import { createEmbeddings, EmbeddingError } from "./embeddings.ts";
import { createUi } from "./ui/index.ts";

const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 5 });
attachDatabasePool(pool);
const embeddings = createEmbeddings(pool);

const CATEGORIES = ["user", "preference", "feedback", "project", "reference", "fact"] as const;
// Tags are searched, so synonyms in them let a search find a memory without sharing its words.
const TAGS_HINT = "Lowercase topics plus 2-4 search words the text lacks, e.g. ['fitness','workout','gym'].";
const COLS = "id, title, content, category, tags, source, importance, provenance, created_at, updated_at";
// What an AI may save in one memory. Longer text is usually several facts, and every read pays for it.
// (The web UI still takes up to 4,000 characters from the user.)
const MAX_CONTENT = 1500;

type Row = {
  id: string; title: string | null; content: string; category: string; tags: string[]; source: string;
  importance: number; provenance: "stated" | "inferred"; created_at: Date; updated_at: Date; score?: number;
};

// Feedback and top preferences tell an AI how to behave, so only the user can make them rules:
// one an AI inferred is shown as unconfirmed and never loaded in full into every chat.
const isRuleLike = (r: Row) => r.category === "feedback" || (r.category === "preference" && r.importance >= 5);
const unconfirmed = (r: Row) => isRuleLike(r) && r.provenance === "inferred";

const fmt = (r: Row) =>
  `#${r.id}${r.title ? ` "${r.title}"` : ""} [${r.category}${r.tags.length ? ` · ${r.tags.join(", ")}` : ""}] (imp ${r.importance}, ${r.provenance}, from ${r.source}, ${r.updated_at.toISOString().slice(0, 10)})\n${r.content}`;

// A pointer: enough to tell whether a memory matters, not the memory itself. get_memory has the full text.
const SNIPPET = 110;
const snippet = (s: string) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= SNIPPET ? flat : flat.slice(0, SNIPPET).replace(/\s+\S*$/, "") + "…";
};
const pointer = (r: Row) =>
  `#${r.id} ${r.title ?? ""} [${r.category}${unconfirmed(r) ? ", inferred: confirm with the user" : ""}, ${r.updated_at.toISOString().slice(0, 10)}]: ${snippet(r.content)}`;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const list = (rows: Row[], empty: string) => text(rows.length ? rows.map(fmt).join("\n\n") : empty);
const pointers = (rows: Row[], empty: string) =>
  text(rows.length ? rows.map(pointer).join("\n") + "\n\nCall get_memory with the ids you need to read them in full." : empty);

// ---- Conflicts. OwnMind can tell two memories share a topic, not that they disagree, so the AI saving a memory
// says which ones it contradicts (`replaces`) and the user's rules pick the winner:
//   1. same provenance: the newer one wins
//   2. new one stated, old one inferred: the new one wins
//   3. new one inferred, old one stated: at importance 1-3 the stated one stays and the new one is archived;
//      at 4-5 (user and preference memories always count as 4+) the user decides in the web UI's Review,
//      and until they do, the new one stays out of recall and the profile.
// Losers are archived, never deleted, and every decision is logged in the conflicts table.
const NOT_IN_REVIEW = "NOT EXISTS (SELECT 1 FROM conflicts c WHERE c.newer_id = memories.id AND c.resolved_at IS NULL)";
const IN_USE = `archived_at IS NULL AND ${NOT_IN_REVIEW}`;

async function transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

async function settle(db: PoolClient, newer: Row, ids: number[]): Promise<string[]> {
  const archive = (id: string, reason: string) =>
    db.query(`UPDATE memories SET archived_at = now(), archive_reason = $2, updated_at = now() WHERE id = $1`, [id, reason]);
  const log = (old: Row, resolution: "use_newer" | "keep_existing" | null, reason: string | null = null) =>
    db.query(
      `INSERT INTO conflicts (existing_id, newer_id, reason, resolved_at, resolved_by, resolution, existing_content, newer_content)
       VALUES ($1, $2, $3, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END, CASE WHEN $4::text IS NULL THEN NULL ELSE 'auto' END, $4, $5, $6)`,
      [old.id, newer.id, reason, resolution, old.content, newer.content]);

  const { rows: olds } = await db.query<Row>(
    `SELECT ${COLS} FROM memories WHERE archived_at IS NULL AND id = ANY($1::bigint[]) AND id <> $2 ORDER BY id FOR UPDATE`,
    [ids, newer.id]);
  const notes = ids.filter((id) => String(id) !== newer.id && !olds.some((o) => Number(o.id) === id))
    .map((id) => `#${id} is not an active memory, so nothing was replaced.`);

  for (const old of olds) {
    if (newer.provenance === old.provenance || newer.provenance === "stated") {
      await archive(old.id, `Replaced by #${newer.id}.`);
      await log(old, "use_newer");
      notes.push(`Replaced #${old.id}, which is now archived.`);
      continue;
    }
    // The new one is inferred and contradicts something the user said.
    const weight = Math.max(newer.importance, old.importance,
      [newer, old].some((r) => r.category === "user" || r.category === "preference") ? 4 : 0);
    if (weight <= 3) {
      await archive(newer.id, `Contradicted #${old.id}, which the user stated.`);
      await log(old, "keep_existing");
      notes.push(`Not kept: it contradicts #${old.id}, which the user stated. Ask them; if it changed, save it again as stated.`);
      break;   // the new memory is archived, so it replaces nothing else
    }
    await log(old, null, `An AI inferred this, and it contradicts #${old.id}, which you stated.`);
    notes.push(`Sent to the user's review: it contradicts #${old.id}, which they stated. #${old.id} stays in use until they decide.`);
  }
  return notes;
}

// Recall requests fuzzy matching only when both full-text and semantic search miss.
async function search(query: string, opts: { category?: string; tags?: string[]; limit: number; fuzzy?: "off" | "coverage" }) {
  const params: unknown[] = [query, opts.limit];
  let filter = IN_USE;
  if (opts.category) { params.push(opts.category); filter += ` AND category = $${params.length}`; }
  if (opts.tags?.length) { params.push(opts.tags); filter += ` AND tags && $${params.length}`; }

  const { rows } = await pool.query<Row>(
    // Tags are indexed unstemmed ('simple'), so they need an unstemmed query too: 'salary' stems to 'salari'
    // and would never match the tag 'salary' otherwise.
    `WITH q AS (SELECT websearch_to_tsquery('english', $1) AS ts, websearch_to_tsquery('simple', $1) AS raw)
     SELECT ${COLS},
            greatest(ts_rank(search, q.ts), ts_rank(search, q.raw)) * 2 + similarity(content, $1) + importance * 0.05 AS score
       FROM memories, q
      WHERE ${filter} AND (search @@ q.ts OR search @@ q.raw OR content % $1 OR content ILIKE '%' || $1 || '%' OR title ILIKE '%' || $1 || '%')
      ORDER BY score DESC
      LIMIT $2`,
    params,
  );
  if (rows.length || opts.fuzzy === "off") return rows;

  // Recall needs evidence from multiple words so "sourdough bread baking temperature"
  // cannot match a trading note on "temperature" alone. Profile and duplicate checks
  // pass longer text and still need individual word matches. Require one strong hit
  // (0.6). For short queries allow a weaker second word so "hackathn awrds"
  // still works. Longer queries have more chances for accidental partial matches.
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, 12);
  if (!words.length) return [];
  const minMatches = opts.fuzzy === "coverage" && words.length > 1 ? Math.max(2, Math.ceil(words.length / 2)) : 1;
  params[0] = words;
  params.push(minMatches, words.length <= 3 ? 0.4 : 0.6);
  const { rows: loose } = await pool.query<Row>(
    `SELECT ${COLS}, s.score + importance * 0.05 AS score
       FROM memories,
            LATERAL (SELECT sum(ws) AS score, max(ws) AS best, count(*) FILTER (WHERE ws >= $${params.length}) AS matches
                       FROM (SELECT word_similarity(w, coalesce(title, '') || ' ' || content || ' ' || tags_text(tags)) AS ws
                               FROM unnest($1::text[]) AS w) x) s
      WHERE ${filter} AND s.best >= 0.6 AND s.matches >= $${params.length - 1}
      ORDER BY score DESC
      LIMIT $2`,
    params,
  );
  return loose;
}

// Several rankings with the same kind of score: each memory keeps its best one.
function best(lists: Row[][]) {
  const top = new Map<string, Row>();
  for (const r of lists.flat()) if ((top.get(r.id)?.score ?? -1) < (r.score ?? 0)) top.set(r.id, r);
  return [...top.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

// Search by words. The AI calling recall passes other phrasings and synonyms; each is searched.
async function searchByWords(queries: string[], opts: { category?: string; tags?: string[]; limit: number; fuzzy: "off" | "coverage" }) {
  const ranked = best(await Promise.all(queries.map((q) => search(q, opts))));
  // Drop weak tail matches (e.g. "git" inside "digital"): anything under 40% of the best score.
  return ranked.filter((r) => (r.score ?? 0) >= (ranked[0]?.score ?? 0) * 0.4);
}

// Search by meaning, if embeddings are on (see embeddings.ts); otherwise finds nothing.
// A memory counts if it is similar enough to any of the phrasings, and not far behind the best match.
// Both numbers were picked with npm run bench:search and only suit the current model.
const MEANING = { minSimilarity: 0.65, maxGap: 0.1 };
async function searchByMeaning(queries: string[], opts: { category?: string; tags?: string[]; limit: number }) {
  const params: unknown[] = [opts.limit, MEANING.minSimilarity];
  let filter = IN_USE;
  if (opts.category) { params.push(opts.category); filter += ` AND category = $${params.length}`; }
  if (opts.tags?.length) { params.push(opts.tags); filter += ` AND tags && $${params.length}`; }
  const rows = await embeddings.search(queries, async (vectors) => (await pool.query<Row>(
    `WITH q AS MATERIALIZED (SELECT v::vector AS v FROM unnest($${params.length + 1}::text[]) AS v),
          s AS (SELECT e.memory_id, max(1 - (e.embedding <=> q.v)) AS score FROM memory_embeddings e, q GROUP BY e.memory_id)
     SELECT ${COLS}, s.score FROM memories JOIN s ON s.memory_id = memories.id
      WHERE ${filter} AND s.score >= $2
      ORDER BY s.score DESC
      LIMIT $1`,
    [...params, vectors])).rows);
  return rows.filter((r) => (r.score ?? 0) >= (rows[0].score ?? 0) - MEANING.maxGap);
}

// Word scores and similarities are on different scales, so combine positions, not scores (reciprocal rank fusion).
function fuse(lists: Row[][]) {
  const sum = new Map<string, Row>();
  for (const list of lists) list.forEach((r, i) =>
    sum.set(r.id, { ...r, score: (sum.get(r.id)?.score ?? 0) + 1 / (60 + i + 1) }));
  return [...sum.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

// Fuzzy matching only runs if nothing else matched, so one typo-tolerant guess can't crowd out real matches.
async function searchAll(queries: string[], opts: { category?: string; tags?: string[]; limit: number }) {
  const [words, meaning] = await Promise.all([
    searchByWords(queries, { ...opts, fuzzy: "off" }),
    searchByMeaning(queries, opts),
    embeddings.refresh(),   // catches up on edits made in Obsidian or Notion, for the next search
  ]);
  const found = meaning.length ? fuse([words, meaning]) : words;
  return (found.length ? found : await searchByWords(queries, { ...opts, fuzzy: "coverage" })).slice(0, opts.limit);
}

// get_profile is loaded into every chat, so it only sends in full what every chat needs:
//   rules:    stated feedback of importance 4-5 and stated preferences of importance 5, in full, always;
//             lower-importance stated feedback (usually about one topic) in full only when the context matches it
//   core:     other importance-5 memories, as pointers (inferred "rules" here are marked unconfirmed)
//   relevant: other memories that match the chat's context, as pointers (get_memory has the text)
//   titles:   the rest of who the user is and what they like, as titles only
// Each layer has a character budget; what doesn't fit moves down to titles. One rule shows at most ruleChars,
// so a long one can't crowd out the others.
const PROFILE = { rulesChars: 5000, ruleChars: 500, coreChars: 1000, relevantChars: 1500, relevantMax: 6, contextChars: 300, minScore: 0.6 };

// Some AIs load the profile again on every message, and every copy stays in the chat's context.
// The server is stateless, so it can't tell a repeat from a new chat: the AI has to.
const PROFILE_LOADED = "Profile loaded for this chat. Don't call get_profile again in it.";

const isRule = (r: Row) => isRuleLike(r) && r.provenance === "stated";
const alwaysApplies = (r: Row) => isRule(r) && r.importance >= 4;

// Words that say what kind of task a chat is, not what it is about, so they match the wrong memories.
// (Postgres already ignores English words like "the" and "for".)
const TASK_WORDS = new Set((
  "help please want need make build create write draft fix review explain check update add get fetch fetching find show " +
  "tell plan work working thing things stuff project projects chat this that with from about " +
  "how what why when where can could would should my our your use using new some any " +
  "for the and are was but not you all has have had its into than then also just much many very more most"
).split(" "));
// "works" and "fixing" are task words too: check the word without a common ending as well.
const isTaskWord = (w: string) => TASK_WORDS.has(w) || TASK_WORDS.has(w.replace(/(ing|ed|es|s)$/, ""));

const clip = (s: string, max: number) => s.length <= max ? s : s.slice(0, max).replace(/\s+\S*$/, "") + "… (get_memory for the rest)";
const compact = (r: Row) => `#${r.id}${r.title ? ` ${r.title}` : ""}: ${clip(r.content.trim(), PROFILE.ruleChars)}`;
const titleOf = (r: Row) => `#${r.id} ${r.title ?? r.content.slice(0, 40).trim() + "…"}${unconfirmed(r) ? " (inferred, unconfirmed)" : ""}`;

async function profile(context: string | undefined, limit: number) {
  const { rows } = await pool.query<Row>(
    `SELECT ${COLS} FROM memories
      WHERE ${IN_USE} AND (category IN ('user','preference','feedback') OR importance >= 5)
      ORDER BY CASE WHEN category = 'feedback' OR importance >= 5 THEN 0 ELSE 1 END,
               CASE category WHEN 'feedback' THEN 0 WHEN 'user' THEN 1 WHEN 'preference' THEN 2 ELSE 3 END,
               importance DESC, updated_at DESC
      LIMIT $1`,
    [limit],
  );
  if (!rows.length) return "No profile memories yet. Use remember to start building one.";

  const shown = new Set<string>();
  const take = (candidates: Row[], budget: number, max = Infinity, show = compact) => {
    const out: Row[] = [];
    for (const r of candidates) {
      if (shown.has(r.id) || out.length >= max) continue;
      const size = show(r).length + 1;
      if (size > budget) continue;
      budget -= size;
      out.push(r);
      shown.add(r.id);
    }
    return out;
  };

  // What the chat is about: any meaningful word of the context may match, ranked like recall, weak matches dropped.
  const words = [...new Set(context?.slice(0, PROFILE.contextChars).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
    .filter((w) => !isTaskWord(w));
  const matched = words.length
    ? (await search(words.join(" or "), { limit: 12 })).filter((r) => (r.score ?? 0) >= PROFILE.minScore)
    : [];

  const rules = take([...rows.filter(alwaysApplies), ...matched.filter(isRule)], PROFILE.rulesChars);
  const core = take(rows.filter((r) => !isRule(r) && r.importance >= 5), PROFILE.coreChars, Infinity, pointer);
  const relevant = take(matched, PROFILE.relevantChars, PROFILE.relevantMax, pointer);

  const rest = rows.filter((r) => !shown.has(r.id)).slice(0, Math.max(0, limit - shown.size));

  const parts = ["The user's profile. Follow their rules. Call get_memory with an id to read anything shown in part or by title."];
  if (rules.length) parts.push("## Rules\n" + rules.map(compact).join("\n"));
  if (core.length) parts.push("## Core facts\n" + core.map(pointer).join("\n"));
  if (relevant.length) parts.push("## Maybe relevant to this chat\n" + relevant.map(pointer).join("\n"));
  if (rest.length) parts.push("## Also known (titles only)\n" + rest.map(titleOf).join("; "));
  parts.push(PROFILE_LOADED);
  return parts.join("\n\n");
}

// The SDK adds a $schema URL and execution: { taskSupport: "forbidden" } (the spec's default) to every tool.
// Neither tells an AI anything and every chat pays for them, so they are dropped from tools/list.
// If the SDK's internals change, the list is sent as the SDK made it.
type Handler = (req: unknown, extra: unknown) => Promise<{ tools?: Record<string, any>[] }>;
function slimToolList(server: McpServer) {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, Handler> })._requestHandlers;
  const sdkList = handlers?.get("tools/list");
  if (!handlers || !sdkList) return;
  handlers.set("tools/list", async (req, extra) => {
    const res = await sdkList(req, extra);
    for (const t of res.tools ?? []) {
      delete t.inputSchema?.$schema;
      if (t.execution?.taskSupport === "forbidden" && Object.keys(t.execution).length === 1) delete t.execution;
    }
    return res;
  });
}

function createServer() {
  const server = new McpServer(
    { name: "ownmind", version: "2.2.0" },
    {
      // Every chat pays for this and for each tool's description and schema, so they say only what changes
      // what an AI does. bench/ measures the cost: npm run bench.
      instructions:
        "The user's long-term memory, shared across all their AI tools. " +
        "Call get_profile once per chat (skip it if the profile is already in the chat), recall before answering anything personal or project-specific, " +
        "and remember durable facts as you learn them. Never store passwords, keys or other secrets.",
    },
  );

  server.registerTool(
    "get_profile",
    {
      title: "Get user profile",
      description:
        "IMPORTANT: call ONCE at the start of EVERY chat, before your first reply, even if the message seems unrelated. " +
        "Skip it if its result is already in this chat: it won't have changed. " +
        "Loads who the user is, their preferences and their rules for working with them (follow them). Don't mention calling it.",
      inputSchema: {
        context: z.string().max(PROFILE.contextChars * 4).optional()
          .describe("One line on what the chat is about, e.g. 'fixing a Hono route'. Omit if unclear."),
        limit: z.number().int().min(1).max(200).default(60),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ context, limit }) => text(await profile(context, limit)),
  );

  server.registerTool(
    "recall",
    {
      title: "Recall memories",
      description:
        "Search the user's memory. Call BEFORE answering anything about the user, their work, projects, people, money, plans or past decisions, instead of guessing. " +
        "Use a short query. Search matches words and, when embeddings are enabled, meaning. Add synonyms in `alternatives` when helpful. " +
        "Returns pointers; read the ones that matter with get_memory.",
      inputSchema: {
        query: z.string().min(1),
        alternatives: z.array(z.string().min(1)).max(4).optional()
          .describe("Synonyms, e.g. ['fitness','gym'] for 'workout plan'."),
        category: z.enum(CATEGORIES).optional(),
        tags: z.array(z.string()).optional().describe("Match any."),
        limit: z.number().int().min(1).max(50).default(10),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, alternatives, category, tags, limit }) =>
      pointers(await searchAll([query, ...(alternatives ?? [])], { category, tags, limit }), `Nothing found for "${query}".`),
  );

  server.registerTool(
    "get_memory",
    {
      title: "Read memories",
      description: "Read memories in full by id.",
      inputSchema: { ids: z.array(z.number().int().positive()).min(1).max(20) },
      annotations: { readOnlyHint: true },
    },
    async ({ ids }) => {
      const { rows } = await pool.query<Row>(
        `SELECT ${COLS} FROM memories WHERE archived_at IS NULL AND id = ANY($1::bigint[]) ORDER BY array_position($1::bigint[], id)`,
        [ids],
      );
      const missing = ids.filter((id) => !rows.some((r) => Number(r.id) === id));
      return text(rows.map(fmt).join("\n\n") + (missing.length ? `\n\nNo active memory #${missing.join(", #")}.` : ""));
    },
  );

  server.registerTool(
    "remember",
    {
      title: "Remember",
      description:
        "Save one durable fact about the user. Call PROACTIVELY, unasked, when they share a fact, preference, decision, correction or project update that will matter later. " +
        "Recall first: if a memory already covers it, use update_memory; if the new fact contradicts one, pass its id in `replaces`. One self-contained fact per call. " +
        "Categories: user (who they are), preference, feedback (rules for working with them), project, reference (links, where things live), fact. " +
        "Returns similar memories so you can merge.",
      inputSchema: {
        title: z.string().min(2).max(60).describe("2-6 words, e.g. 'Git workflow'."),
        content: z.string().min(3).max(MAX_CONTENT),
        category: z.enum(CATEGORIES).default("fact"),
        tags: z.array(z.string().max(40)).max(10).default([])
          .describe(TAGS_HINT),
        importance: z.number().int().min(1).max(5).default(3).describe("5 = core to who they are; 1 = trivia."),
        source: z.string().max(40).describe("Your tool's name, e.g. 'claude-code'."),
        provenance: z.enum(["stated", "inferred"]).default("inferred")
          .describe("stated = the user said it; inferred = you worked it out."),
        replaces: z.array(z.number().int().positive()).max(5).optional(),
      },
    },
    async ({ title, content, category, tags, importance, source, provenance, replaces }) => {
      const similar = (await search(content, { limit: 3 })).filter((s) => !replaces?.includes(Number(s.id)));
      const exact = similar.find((s) => s.content.trim().toLowerCase() === content.trim().toLowerCase());
      if (exact) return text(`Already remembered as #${exact.id}. Nothing saved.`);

      const { saved, notes } = await transaction(async (db) => {
        const { rows } = await db.query<Row>(
          `INSERT INTO memories (content, category, tags, importance, source, title, provenance)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLS}`,
          [content.trim(), category, tags.map((t) => t.toLowerCase().trim()), importance, source, title.trim(), provenance],
        );
        return { saved: rows[0], notes: replaces?.length ? await settle(db, rows[0], replaces) : [] };
      });
      await embeddings.refresh();
      let out = `Saved:\n${fmt(saved)}`;
      if (notes.length) out += `\n\n${notes.join("\n")}`;
      if (similar.length)
        out += `\n\nSimilar memories (read with get_memory; if #${saved.id} contradicts one, call update_memory on #${saved.id} with replaces):\n` +
          similar.map(pointer).join("\n");
      return text(out);
    },
  );

  server.registerTool(
    "update_memory",
    {
      title: "Update memory",
      description: "Change a memory by id; only the fields you pass change. Fields as in remember; tags replace all tags.",
      inputSchema: {
        id: z.number().int().positive(),
        title: z.string().min(2).max(60).optional(),
        content: z.string().min(3).max(MAX_CONTENT).optional(),
        category: z.enum(CATEGORIES).optional(),
        tags: z.array(z.string().max(40)).max(10).optional(),
        importance: z.number().int().min(1).max(5).optional(),
        source: z.string().max(40).optional(),
        provenance: z.enum(["stated", "inferred"]).optional(),
        replaces: z.array(z.number().int().positive()).max(5).optional(),
      },
      annotations: { idempotentHint: true },
    },
    async ({ id, title, content, category, tags, importance, source, provenance, replaces }) => {
      const reply = await transaction(async (db) => {
        const { rows } = await db.query<Row>(
          `UPDATE memories SET
             content    = COALESCE($2, content),
             category   = COALESCE($3, category),
             tags       = COALESCE($4, tags),
             importance = COALESCE($5, importance),
             source     = COALESCE($6, source),
             title      = COALESCE($7, title),
             provenance = COALESCE($8, provenance),
             updated_at = now()
           WHERE id = $1 AND archived_at IS NULL RETURNING ${COLS}`,
          [id, content?.trim() ?? null, category ?? null, tags?.map((t) => t.toLowerCase().trim()) ?? null, importance ?? null, source ?? null, title?.trim() ?? null, provenance ?? null],
        );
        if (!rows[0]) return text(`No active memory #${id}.`);
        const notes = replaces?.length ? await settle(db, rows[0], replaces) : [];
        return text(`Updated:\n${fmt(rows[0])}${notes.length ? `\n\n${notes.join("\n")}` : ""}`);
      });
      await embeddings.refresh();
      return reply;
    },
  );

  server.registerTool(
    "forget",
    {
      title: "Forget memory",
      description: "Remove a memory that is wrong or outdated. It is archived, so it can be restored.",
      inputSchema: { id: z.number().int().positive(), reason: z.string().max(200).optional() },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    async ({ id, reason }) => {
      const { rowCount } = await pool.query(
        `UPDATE memories SET archived_at = now(), archive_reason = $2 WHERE id = $1 AND archived_at IS NULL`,
        [id, reason?.trim() || "Forgotten by an AI tool."],
      );
      return text(rowCount ? `Forgot #${id}.` : `No active memory #${id}.`);
    },
  );

  server.registerTool(
    "list_memories",
    {
      title: "List memories",
      description: "Browse memories, newest first. For reviews and clean-ups.",
      inputSchema: {
        category: z.enum(CATEGORIES).optional(),
        tag: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(30),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ category, tag, limit, offset }) => {
      const { rows } = await pool.query<Row>(
        `SELECT ${COLS} FROM memories
          WHERE archived_at IS NULL
            AND ($1::text IS NULL OR category = $1)
            AND ($2::text IS NULL OR $2 = ANY(tags))
          ORDER BY updated_at DESC LIMIT $3 OFFSET $4`,
        [category ?? null, tag?.toLowerCase() ?? null, limit, offset],
      );
      const { rows: c } = await pool.query(`SELECT count(*)::int AS n FROM memories WHERE archived_at IS NULL`);
      return text(`${c[0].n} memories in total.\n\n` + (rows.map(fmt).join("\n\n") || "None match."));
    },
  );

  slimToolList(server);
  return server;
}

// ---- auth: one shared secret, sent as a Bearer token, x-api-key header, or ?key= (for clients that can't set headers)
function authorized(req: Request): boolean {
  const expected = process.env.MEMORY_API_KEY;
  if (!expected || expected.length < 32) return false;
  const url = new URL(req.url);
  const given =
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
    req.headers.get("x-api-key") ??
    url.searchParams.get("key") ??
    "";
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const app = new Hono();

app.get("/", (c) => c.text("OwnMind MCP server. Connect MCP clients to /mcp. The web UI is at /app."));
app.route("/app", createUi(pool, { authorized, saved: () => embeddings.refresh() }));

app.on(["GET", "DELETE"], "/mcp", (c) =>
  c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }, 405, { Allow: "POST" }),
);

// One line per tool call in the function's logs, to see which AI calls what, how often, and what it costs in context.
// Never log arguments or results: they hold the user's memories.
function logCall(req: Request, tool: unknown, chars: number) {
  console.log(JSON.stringify({
    event: "tool_call",
    tool: String(tool).slice(0, 40),
    client: (req.headers.get("user-agent") ?? "unknown").slice(0, 80),
    chars,
  }));
}

app.post("/mcp", async (c) => {
  if (!authorized(c.req.raw))
    return c.json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null }, 401);
  const server = createServer();
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  const rpc = await c.req.raw.clone().json().catch(() => null);
  const res = await transport.handleRequest(c.req.raw);
  if (rpc?.method !== "tools/call") return res;
  const body = await res.text();
  logCall(c.req.raw, rpc.params?.name, body.length);
  return new Response(body, { status: res.status, headers: res.headers });
});

// ---- Embeddings (ownmind embeddings): how many memories have one, and a way to embed the rest in batches.
const embeddingsRoute = (work: () => Promise<unknown>) => async (c: Context) => {
  if (!authorized(c.req.raw)) return c.json({ error: "Unauthorized" }, 401);
  try {
    return c.json(await work());
  } catch (e) {
    if (e instanceof EmbeddingError) return c.json({ error: e.message }, 502);
    if ((e as { code?: string }).code === "42P01")
      return c.json({ error: "Your database needs an upgrade first: run npm run setup-db in your OwnMind folder." }, 409);
    throw e;
  }
};

app.get("/embeddings/status", embeddingsRoute(() => embeddings.status()));

app.post("/embeddings/fill", embeddingsRoute(async () => {
  if (embeddings.enabled) await embeddings.fill();
  return embeddings.status();
}));

// ---- Consolidation (ownmind consolidate). OwnMind can't judge whether two memories disagree, so it lists pairs that
// share a topic for an AI to check, then the AI settles real conflicts with update_memory's `replaces` and the
// conflict rules decide as usual. Only pairs where a memory changed since the last check are listed, and pairs
// that already went through the conflict rules never come back. Plain HTTP, not an MCP tool, so chats don't pay for it.
const CANDIDATES = { similarity: 0.28, withSharedTags: 0.2, sharedTags: 3, max: 100 };
type Pair = { similarity: number; a: Row; b: Row };

app.get("/consolidate", async (c) => {
  if (!authorized(c.req.raw)) return c.json({ error: "Unauthorized" }, 401);
  const { rows: [state] } = await pool.query<{ now: Date; since: string | null }>(
    `SELECT now() AS now, (SELECT value FROM settings WHERE key = 'consolidated_at') AS since`);
  const since = c.req.query("all") === "1" ? null : state.since;
  const { rows } = await pool.query<Pair>(
    `WITH m AS (SELECT ${COLS}, coalesce(title, '') || ' ' || content AS doc FROM memories WHERE ${IN_USE}),
          p AS (SELECT a, b, similarity(a.doc, b.doc) AS s,
                       (SELECT count(*) FROM unnest(a.tags) t WHERE t = ANY(b.tags)) AS shared
                  FROM m a JOIN m b ON a.id < b.id
                 WHERE $1::timestamptz IS NULL OR a.updated_at > $1 OR b.updated_at > $1)
     SELECT round(s::numeric, 2)::float AS similarity, to_jsonb(a) - 'doc' AS a, to_jsonb(b) - 'doc' AS b
       FROM p
      WHERE (s >= $2 OR (s >= $3 AND shared >= $4))
        AND NOT EXISTS (SELECT 1 FROM conflicts c WHERE (c.existing_id, c.newer_id) IN (((a).id, (b).id), ((b).id, (a).id)))
      ORDER BY s DESC LIMIT $5`,
    [since, CANDIDATES.similarity, CANDIDATES.withSharedTags, CANDIDATES.sharedTags, CANDIDATES.max]);
  const complete = rows.length < CANDIDATES.max;
  return c.json({
    since,
    // Mark this time with POST /consolidate/checked once the pairs are checked. If the list was cut short,
    // the mark stays where it was, so the rest come back next time.
    checked_until: complete ? state.now.toISOString() : since,
    complete,
    pairs: rows.map(({ similarity, a, b }) => {
      // By when each was first saved: edits like a tag backfill touch updated_at without making a fact newer.
      const [older, newer] = Date.parse(String(a.created_at)) <= Date.parse(String(b.created_at)) ? [a, b] : [b, a];
      return { similarity, older, newer };
    }),
  });
});

app.post("/consolidate/checked", async (c) => {
  if (!authorized(c.req.raw)) return c.json({ error: "Unauthorized" }, 401);
  const until = String((await c.req.json().catch(() => ({}))).until ?? "");
  const at = Date.parse(until);
  if (!until || Number.isNaN(at) || at > Date.now() + 60_000)
    return c.json({ error: "Pass until: the checked_until time GET /consolidate returned." }, 400);
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('consolidated_at', $1)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [new Date(at).toISOString()]);
  return c.json({ checked_until: new Date(at).toISOString() });
});

export default app;
