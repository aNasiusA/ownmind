// The web UI at /app: browse, search, edit, archive and restore memories, and settle conflicts.
// It has its own password (UI_PASSWORD), separate from the API key the AI tools use.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Pool } from "pg";
import {
  CATEGORIES, archiveView, archivedView, editorView, loginView, memoriesView, notFoundView, reviewView, settledView,
  type Conflict, type Counts, type ListFilters, type Memory, type Settled, type SettledDetail,
} from "./views.ts";

const COLS = "id, title, content, category, tags, source, importance, provenance, created_at, updated_at, archived_at, archive_reason";
const COOKIE = "ownmind_ui";
const HOUR = 3600;

type Env = { Variables: { nonce: string } };

// ---- the password: one set with `ownmind ui password` (stored hashed in the settings table) wins over UI_PASSWORD.
type Secret = { kind: "hash" | "env"; value: string };
const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const same = (a: string, b: string) => {
  const x = createHash("sha256").update(a).digest(), y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
};

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64url")}$${(await scryptAsync(pw, salt, 32)).toString("base64url")}`;
}
async function checkPassword(pw: string, secret: Secret) {
  if (secret.kind === "env") return same(pw, secret.value);
  const [, salt, hash] = secret.value.split("$");
  const got = await scryptAsync(pw, Buffer.from(salt, "base64url"), 32);
  return timingSafeEqual(got, Buffer.from(hash, "base64url"));
}

// ---- sessions: a signed expiry time in an HttpOnly cookie. Changing the password or the API key signs everyone out.
const keyFor = (secret: Secret) =>
  createHash("sha256").update(`ownmind-ui\0${secret.value}\0${process.env.MEMORY_API_KEY ?? ""}`).digest();
const sign = (key: Buffer, exp: number) => createHmac("sha256", key).update(String(exp)).digest("base64url");

function sessionOk(c: Context, secret: Secret | null): boolean {
  const [exp, sig] = (getCookie(c, COOKIE) ?? "").split(".");
  if (!secret || !exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return same(sig, sign(keyFor(secret), Number(exp)));
}

const isHttps = (c: Context) => (c.req.header("x-forwarded-proto") ?? new URL(c.req.url).protocol.replace(":", "")) === "https";
const safeNext = (p: unknown) => (typeof p === "string" && p.startsWith("/app/") && !p.startsWith("//") ? p : "/app/memories");
const str = (v: unknown) => (typeof v === "string" ? v : "");

export function createUi(pool: Pool, opts: { authorized: (req: Request) => boolean; saved: () => Promise<unknown> }) {
  const ui = new Hono<Env>();

  async function secret(): Promise<Secret | null> {
    try {
      const { rows } = await pool.query<{ value: string }>(`SELECT value FROM settings WHERE key = 'ui_password'`);
      if (rows[0]) return { kind: "hash", value: rows[0].value };
    } catch (e) {
      if ((e as { code?: string }).code !== "42P01") throw e;   // no settings table yet: fall back to UI_PASSWORD
    }
    const pw = process.env.UI_PASSWORD;
    return pw && pw.length >= 12 ? { kind: "env", value: pw } : null;
  }
  const signedIn = async (c: Context) => sessionOk(c, await secret());

  // Headers for every UI page: no framing, no caching, scripts only with this request's nonce.
  ui.use("*", async (c, next) => {
    const nonce = randomBytes(16).toString("base64");
    c.set("nonce", nonce);
    await next();
    c.header("Content-Security-Policy",
      `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; ` +
      `font-src https://fonts.gstatic.com; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
    c.header("X-Frame-Options", "DENY");
    c.header("Referrer-Policy", "same-origin");
    c.header("Cache-Control", "no-store");
  });

  // ---- `ownmind ui password`: set a new web UI password with the API key. Signs everyone out.
  ui.post("/api/password", async (c) => {
    if (!opts.authorized(c.req.raw)) return c.json({ error: "Unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as { password?: unknown };
    const pw = typeof body.password === "string" ? body.password : "";
    if (pw.length < 12 || pw.length > 200) return c.json({ error: "The password needs 12 to 200 characters." }, 400);
    try {
      await pool.query(
        `INSERT INTO settings (key, value) VALUES ('ui_password', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [await hashPassword(pw)]);
    } catch (e) {
      if ((e as { code?: string }).code === "42P01")
        return c.json({ error: "Your database needs an upgrade first: run npm run setup-db in your OwnMind folder." }, 409);
      throw e;
    }
    return c.json({ ok: true });
  });

  // Forms only from this site (cookies are SameSite=Lax too).
  ui.use("*", async (c, next) => {
    if (c.req.method === "POST") {
      const origin = c.req.header("origin");
      const host = c.req.header("x-forwarded-host") ?? c.req.header("host");
      if (origin && host && new URL(origin).host !== host) return c.text("Forbidden", 403);
    }
    await next();
  });

  // ---- sign in and out
  ui.get("/login", async (c) => {
    const s = await secret();
    if (sessionOk(c, s)) return c.redirect("/app/memories");
    return c.html(loginView(c.get("nonce"), { off: !s, next: c.req.query("next") }));
  });

  ui.post("/login", async (c) => {
    const s = await secret();
    const body = await c.req.parseBody();
    if (!s) return c.html(loginView(c.get("nonce"), { off: true }), 503);
    const key = keyFor(s);
    if (!(await checkPassword(str(body.password), s))) {
      await new Promise((r) => setTimeout(r, 600));   // slow down guessing
      return c.html(loginView(c.get("nonce"), { error: "That password isn't right.", next: str(body.next) }), 401);
    }
    const remember = body.remember === "1";
    const exp = Math.floor(Date.now() / 1000) + (remember ? 30 * 24 * HOUR : 12 * HOUR);
    setCookie(c, COOKIE, `${exp}.${sign(key, exp)}`, {
      path: "/app", httpOnly: true, sameSite: "Lax", secure: isHttps(c),
      ...(remember ? { maxAge: 30 * 24 * HOUR } : {}),
    });
    return c.redirect(safeNext(body.next), 303);
  });

  ui.post("/logout", (c) => {
    deleteCookie(c, COOKIE, { path: "/app" });
    return c.redirect("/app/login", 303);
  });

  // Everything below needs a session.
  ui.use("*", async (c, next) => {
    if (await signedIn(c)) return next();
    if (c.req.method === "GET") return c.redirect(`/app/login?next=${encodeURIComponent(new URL(c.req.url).pathname)}`);
    return c.text("Signed out. Sign in again.", 401);
  });

  // ---- shared data
  async function counts(): Promise<Counts> {
    const { rows } = await pool.query(`
      SELECT (SELECT count(*)::int FROM memories WHERE archived_at IS NULL)     AS total,
             (SELECT count(*)::int FROM memories WHERE archived_at IS NOT NULL) AS archived,
             (SELECT count(*)::int FROM conflicts c
                JOIN memories a ON a.id = c.existing_id AND a.archived_at IS NULL
                JOIN memories b ON b.id = c.newer_id    AND b.archived_at IS NULL
               WHERE c.resolved_at IS NULL)                                     AS open,
             (SELECT coalesce(json_object_agg(category, n), '{}'::json)
                FROM (SELECT category, count(*)::int AS n FROM memories
                       WHERE archived_at IS NULL GROUP BY category) x)          AS by_category`);
    const r = rows[0];
    return { total: r.total, archived: r.archived, open: r.open, byCategory: r.by_category };
  }

  const archive = (db: Pick<Pool, "query">, id: string | number, reason: string) =>
    db.query(`UPDATE memories SET archived_at = now(), archive_reason = $2, updated_at = now()
               WHERE id = $1 AND archived_at IS NULL`, [id, reason]);

  ui.get("/", (c) => c.redirect("/app/memories"));

  // ---- all memories
  ui.get("/memories", async (c) => {
    const q = c.req.query();
    const f: ListFilters = {
      q: (q.q ?? "").trim().slice(0, 200),
      category: CATEGORIES.includes(q.category as never) ? q.category : "",
      provenance: q.provenance === "stated" || q.provenance === "inferred" ? q.provenance : "",
      source: (q.source ?? "").slice(0, 40),
      importance: /^[1-5]$/.test(q.importance ?? "") ? q.importance : "",
      sort: q.sort === "importance" || q.sort === "title" ? q.sort : "",
      limit: Math.min(Math.max(Number(q.limit) || 50, 50), 500),
    };
    const params: unknown[] = [];
    const where = ["archived_at IS NULL"];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace("?", `$${params.length}`)); };
    if (f.q) {
      params.push(f.q);
      const n = params.length;
      where.push(`(search @@ websearch_to_tsquery('english', $${n}) OR title ILIKE '%' || $${n} || '%'
                  OR content ILIKE '%' || $${n} || '%' OR tags_text(tags) ILIKE '%' || $${n} || '%')`);
    }
    if (f.category) add("category = ?", f.category);
    if (f.provenance) add("provenance = ?", f.provenance);
    if (f.source) add("source = ?", f.source);
    if (f.importance) add("importance >= ?", Number(f.importance));
    const order =
      f.sort === "importance" ? "importance DESC, updated_at DESC"
      : f.sort === "title" ? "lower(coalesce(title, content))"
      : f.q ? "ts_rank(search, websearch_to_tsquery('english', $1)) DESC, updated_at DESC"
      : "updated_at DESC";
    params.push(f.limit);
    const [{ rows }, { rows: sources }, k] = await Promise.all([
      pool.query<Memory & { matched: number }>(
        `SELECT ${COLS}, count(*) OVER ()::int AS matched FROM memories
          WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT $${params.length}`, params),
      pool.query<{ source: string }>(`SELECT DISTINCT source FROM memories WHERE archived_at IS NULL ORDER BY 1`),
      counts(),
    ]);
    const saved = q.archived ? "Memory archived. Restore it any time from Archive." : undefined;
    return c.html(memoriesView(c.get("nonce"), k, {
      rows, f, sources: sources.map((s) => s.source), matched: rows[0]?.matched ?? 0, saved,
    }));
  });

  // ---- create and edit
  function readForm(body: Record<string, unknown>) {
    const title = str(body.title).trim();
    const content = str(body.content).trim();
    const category = str(body.category);
    const provenance = str(body.provenance);
    const importance = Number(body.importance);
    const tags = [...new Set(str(body.tags).split(",").map((t) => t.trim().toLowerCase()).filter(Boolean))];
    let error: string | undefined;
    if (title.length < 2 || title.length > 60) error = "Give it a title of 2 to 60 characters.";
    else if (content.length < 3 || content.length > 4000) error = "The memory needs 3 to 4,000 characters.";
    else if (!CATEGORIES.includes(category as never)) error = "Pick a category.";
    else if (provenance !== "stated" && provenance !== "inferred") error = "Pick stated or inferred.";
    else if (!(importance >= 1 && importance <= 5 && Number.isInteger(importance))) error = "Pick an importance from 1 to 5.";
    else if (tags.length > 10 || tags.some((t) => t.length > 40)) error = "Use up to 10 tags, each under 40 characters.";
    return { error, m: { title, content, category, provenance: provenance as Memory["provenance"], importance, tags } };
  }

  ui.get("/memories/new", async (c) =>
    c.html(editorView(c.get("nonce"), await counts(), { m: { content: "", provenance: "stated", importance: 3 } })));

  ui.post("/memories", async (c) => {
    const { error, m } = readForm(await c.req.parseBody());
    if (error) return c.html(editorView(c.get("nonce"), await counts(), { m, error }), 400);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO memories (title, content, category, provenance, importance, tags, source)
       VALUES ($1, $2, $3, $4, $5, $6, 'web-ui') RETURNING id`,
      [m.title, m.content, m.category, m.provenance, m.importance, m.tags]);
    await opts.saved();
    return c.redirect(`/app/memories/${rows[0].id}?saved=1`, 303);
  });

  ui.get("/memories/:id{[0-9]+}", async (c) => {
    const id = c.req.param("id");
    const [{ rows }, k] = await Promise.all([
      pool.query<Memory>(`SELECT ${COLS} FROM memories WHERE id = $1`, [id]),
      counts(),
    ]);
    if (!rows[0]) return c.html(notFoundView(c.get("nonce"), k), 404);
    if (rows[0].archived_at) return c.redirect(`/app/archive/${id}`);
    return c.html(editorView(c.get("nonce"), k, {
      m: rows[0], saved: c.req.query("saved") === "1", restored: c.req.query("restored") === "1",
    }));
  });

  ui.post("/memories/:id{[0-9]+}", async (c) => {
    const id = c.req.param("id");
    const { error, m } = readForm(await c.req.parseBody());
    if (error) {
      const { rows } = await pool.query<Memory>(`SELECT ${COLS} FROM memories WHERE id = $1`, [id]);
      return c.html(editorView(c.get("nonce"), await counts(), { m: { ...rows[0], ...m }, error }), 400);
    }
    const { rowCount } = await pool.query(
      `UPDATE memories SET title = $2, content = $3, category = $4, provenance = $5, importance = $6, tags = $7, updated_at = now()
        WHERE id = $1 AND archived_at IS NULL`,
      [id, m.title, m.content, m.category, m.provenance, m.importance, m.tags]);
    if (!rowCount) return c.html(notFoundView(c.get("nonce"), await counts()), 404);
    await opts.saved();
    return c.redirect(`/app/memories/${id}?saved=1`, 303);
  });

  ui.post("/memories/:id{[0-9]+}/archive", async (c) => {
    await archive(pool, c.req.param("id"), "You archived it in the web UI.");
    return c.redirect("/app/memories?archived=1", 303);
  });

  // ---- archive
  ui.get("/archive", async (c) => {
    const q = (c.req.query("q") ?? "").trim().slice(0, 200);
    const [{ rows }, k] = await Promise.all([
      pool.query<Memory>(
        `SELECT ${COLS} FROM memories WHERE archived_at IS NOT NULL
            AND ($1 = '' OR title ILIKE '%' || $1 || '%' OR content ILIKE '%' || $1 || '%')
          ORDER BY archived_at DESC LIMIT 200`, [q]),
      counts(),
    ]);
    const restored = c.req.query("restored") === "1";
    return c.html(archiveView(c.get("nonce"), k, { rows, q, restored }));
  });

  ui.get("/archive/:id{[0-9]+}", async (c) => {
    const id = c.req.param("id");
    const [{ rows }, k] = await Promise.all([
      pool.query<Memory>(`SELECT ${COLS} FROM memories WHERE id = $1`, [id]),
      counts(),
    ]);
    if (!rows[0]) return c.html(notFoundView(c.get("nonce"), k), 404);
    if (!rows[0].archived_at) return c.redirect(`/app/memories/${id}`);
    return c.html(archivedView(c.get("nonce"), k, { m: rows[0] }));
  });

  ui.post("/archive/:id{[0-9]+}/restore", async (c) => {
    const id = c.req.param("id");
    await pool.query(
      `UPDATE memories SET archived_at = NULL, archive_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
    // From the memory's own page, land on it (now editable); from the list, stay on the list.
    const back = str((await c.req.parseBody()).back);
    return c.redirect(back === "memory" ? `/app/memories/${id}?restored=1` : "/app/archive?restored=1", 303);
  });

  // ---- review queue
  const DONE: Record<string, string> = {
    keep_existing: "Kept the first one. The newer one is archived.",
    use_newer: "Used the newer one. The first one is archived.",
    keep_both: "Kept both.",
    merged: "Merged into one memory. The newer one is archived.",
  };

  ui.get("/review", async (c) => {
    const tab = c.req.query("tab") === "settled" ? "settled" : "open";
    const [{ rows: open }, { rows: settled }, k] = await Promise.all([
      pool.query<{ id: string; existing_id: string; newer_id: string; reason: string | null; created_at: Date }>(
        `SELECT c.id, c.existing_id, c.newer_id, c.reason, c.created_at FROM conflicts c
           JOIN memories a ON a.id = c.existing_id AND a.archived_at IS NULL
           JOIN memories b ON b.id = c.newer_id    AND b.archived_at IS NULL
          WHERE c.resolved_at IS NULL ORDER BY c.created_at LIMIT 100`),
      pool.query<Settled>(
        `SELECT c.id, coalesce(a.title, left(a.content, 48)) AS title, c.resolution, c.resolved_by, c.resolved_at
           FROM conflicts c JOIN memories a ON a.id = c.existing_id
          WHERE c.resolved_at IS NOT NULL ORDER BY c.resolved_at DESC LIMIT 50`),
      counts(),
    ]);
    const ids = open.flatMap((o) => [o.existing_id, o.newer_id]);
    const { rows: mems } = ids.length
      ? await pool.query<Memory>(`SELECT ${COLS} FROM memories WHERE id = ANY($1::bigint[])`, [ids])
      : { rows: [] as Memory[] };
    const byId = new Map(mems.map((m) => [String(m.id), m]));
    const conflicts: Conflict[] = open.map((o) => ({
      id: String(o.id), reason: o.reason, created_at: o.created_at,
      existing: byId.get(String(o.existing_id))!, newer: byId.get(String(o.newer_id))!,
    }));
    const current = conflicts.find((x) => x.id === c.req.query("id")) ?? conflicts[0] ?? null;
    return c.html(reviewView(c.get("nonce"), k, {
      tab, open: conflicts, current, settled, done: DONE[c.req.query("done") ?? ""],
    }));
  });

  // One settled conflict: both memories as they were, then as they are now.
  ui.get("/review/:id{[0-9]+}", async (c) => {
    const id = c.req.param("id");
    const [{ rows }, k] = await Promise.all([
      pool.query<{ existing_id: string; newer_id: string; reason: string | null; created_at: Date; resolved_at: Date | null;
                   resolved_by: string | null; resolution: string | null; existing_content: string | null; newer_content: string | null }>(
        `SELECT existing_id, newer_id, reason, created_at, resolved_at, resolved_by, resolution, existing_content, newer_content
           FROM conflicts WHERE id = $1`, [id]),
      counts(),
    ]);
    const r = rows[0];
    if (!r) return c.html(notFoundView(c.get("nonce"), k), 404);
    if (!r.resolved_at) return c.redirect(`/app/review?id=${id}`);
    const { rows: mems } = await pool.query<Memory>(
      `SELECT ${COLS} FROM memories WHERE id = ANY($1::bigint[])`, [[r.existing_id, r.newer_id]]);
    const byId = new Map(mems.map((m) => [String(m.id), m]));
    const existing = byId.get(String(r.existing_id))!, newer = byId.get(String(r.newer_id))!;
    const d: SettledDetail = {
      id, reason: r.reason, created_at: r.created_at, resolved_at: r.resolved_at,
      resolved_by: r.resolved_by ?? "you", resolution: r.resolution ?? "",
      existing, newer,
      // Older conflicts kept no copy. Only a merge rewrites a memory, so otherwise today's text is the text from then.
      existingBefore: r.existing_content ?? (r.resolution === "merged" ? null : existing.content),
      newerBefore: r.newer_content ?? newer.content,
    };
    return c.html(settledView(c.get("nonce"), k, d));
  });

  ui.post("/review/:id{[0-9]+}", async (c) => {
    const body = await c.req.parseBody();
    const action = str(body.action);
    const merged = str(body.content).trim();
    if (!(action in DONE) || (action === "merged" && (merged.length < 3 || merged.length > 4000)))
      return c.redirect("/app/review", 303);

    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const { rows } = await db.query<{ existing_id: string; newer_id: string }>(
        `SELECT existing_id, newer_id FROM conflicts WHERE id = $1 AND resolved_at IS NULL FOR UPDATE`,
        [c.req.param("id")]);
      if (rows[0]) {
        const { existing_id: a, newer_id: b } = rows[0];
        // Keep both texts as they are now, before a merge rewrites one, for the before-and-after page.
        await db.query(
          `UPDATE conflicts SET existing_content = (SELECT content FROM memories WHERE id = $2),
                                newer_content    = (SELECT content FROM memories WHERE id = $3) WHERE id = $1`,
          [c.req.param("id"), a, b]);
        if (action === "keep_existing") await archive(db, b, `Lost a conflict with #${a}. You kept the other one.`);
        if (action === "use_newer") {
          await archive(db, a, `Replaced by #${b}, which you chose in Review.`);
          await db.query(`UPDATE memories SET provenance = 'stated', updated_at = now() WHERE id = $1`, [b]);   // you confirmed it
        }
        if (action === "merged") {
          await db.query(`UPDATE memories SET content = $2, provenance = 'stated', updated_at = now() WHERE id = $1`, [a, merged]);
          await archive(db, b, `Merged into #${a}.`);
        }
        await db.query(
          `UPDATE conflicts SET resolved_at = now(), resolved_by = 'you', resolution = $2 WHERE id = $1`,
          [c.req.param("id"), action]);
      }
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
    await opts.saved();   // a merge changes the text
    return c.redirect(`/app/review?done=${action}`, 303);
  });

  return ui;
}
