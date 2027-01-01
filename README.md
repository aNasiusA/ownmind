# OwnMind

**One long-term memory for all your AI tools. Self-hosted, free, and yours.**

*Formerly Mnemon.*

Claude remembers some things. ChatGPT remembers other things. Gemini, Cursor and Claude Code each keep their own scraps. None of them share, and all of it lives on someone else's servers, where you can't really see it, fix it or take it with you.

**OwnMind** is a small [MCP](https://modelcontextprotocol.io) server that gives every AI tool you use **one shared memory**, stored in **your own Postgres database**. It runs serverless on [Neon](https://neon.com)'s free plan, so it costs nothing, and an optional sync turns every memory into a note in your [Obsidian](https://obsidian.md) vault or a row in a [Notion](https://www.notion.com) database, where you can read, edit and delete what your AIs know about you.

```
 Claude Code ─┐                                         ┌─ Obsidian vault (optional)
 claude.ai ───┤                                         │   OwnMind/
 Claude app ──┼──► MCP over HTTPS ──►  ownmind  ──► Postgres  ├─ About me/
 Cursor ──────┤      (your API key)   (Neon Function)  (Neon) │  ├─ Preferences/
 any MCP tool ┘                                         └─ ...  two-way sync every 5 min
                                                   (or a Notion database, same idea)
```

## What you get

- **One memory, every tool.** Anything that speaks remote MCP over HTTP can read and write it: Claude Code, claude.ai (web, desktop and mobile), Cursor, VS Code and more.
- **Tools that use it on their own.** The server tells connected AIs to load your profile at the start of a chat, check memory before answering anything about you, and save new facts without being asked.
- **Your data, your database.** Memories live in a Postgres table you own. By default the server sends nothing to any AI company: search runs inside Postgres. ([Search by meaning](#search-by-meaning-optional) is the one exception, and it's off unless you turn it on.)
- **Free and serverless.** Runs on Neon's free plan, scales to zero when idle and wakes on the next request. No servers to babysit.
- **A web UI.** Browse, search and edit memories, restore archived ones, and settle conflicts between what you said and what an AI guessed, at `/app` on your server.
- **Readable and fixable.** Optional two-way sync with Obsidian or Notion: every memory is a note or a database row. Edit it and every AI sees the correction. Delete it and they all forget.
- **Safe by default.** One secret key guards the server, "forget" archives instead of destroying, and the Obsidian and Notion syncs use a database login that can't delete anything.

## What it costs: $0

Everything runs within [Neon's Free plan](https://neon.com/pricing) (no credit card needed). Limits as of December 2026:

| Neon Free plan | Limit | What that means here |
|---|---|---|
| Postgres storage | **1 GB per project** | About **1.7 KB per memory** including search indexes (measured with 20,000 test memories), so roughly **500,000+ memories**. A heavy user might save a few thousand a year. |
| Compute | 100 CU-hours per project per month | The database **scales to zero** after 5 idle minutes and wakes on the next request, so a personal memory uses a tiny fraction of this. |
| Functions | 1M invocations and 10 active capacity-hours per month | Every memory lookup is one invocation. You won't get close. |
| Network transfer | 5 GB per month | Memory replies are a few KB each. |

Check [neon.com/pricing](https://neon.com/pricing) for current numbers. Search uses Postgres full-text search plus fuzzy (trigram) matching, so it needs no paid embedding API. [Search by meaning](#search-by-meaning-optional) is optional and fits in Cloudflare's free plan.

## Setup (about 5 minutes)

### Requirements

- **Node.js 22.20+**
- A free **[Neon account](https://console.neon.tech/signup)**
- The **Neon CLI**: `npm install -g neon@latest`

### Quick setup

```bash
npm install -g github:aNasiusA/ownmind     # or: pnpm add -g, or: bun add -g, with the same github:... name
ownmind init
```

OwnMind installs straight from this repository for now; it's coming to npm as `ownmind`. Until then, don't run `npm install -g ownmind`: that name isn't published yet.

`ownmind init` does every step below for you:

1. Signs you in to Neon if you aren't yet
2. Puts the server code in a new `ownmind` folder (or `ownmind init <folder>`)
3. Creates your Neon project in the region you pick, and the memory table
4. Creates your secret key
5. Deploys the server
6. Logs this computer in, and asks for a [web UI](#web-ui) password
7. Offers to add OwnMind to Claude Code, VS Code and Cursor if it finds them

If anything fails, fix it and run `ownmind init` again: it picks up where it stopped. **Keep the folder:** your key is in its `.env.local`.

Then connect claude.ai and any other tools (`ownmind connect` shows how, and [step 6](#6-connect-your-ai-tools) has the details), and do [step 7](#7-make-sure-your-ai-actually-uses-it).

### Or set it up by hand

#### 1. Get the code

```bash
git clone https://github.com/aNasiusA/ownmind.git
cd ownmind
npm install
```

#### 2. Create your Neon project

Neon Functions run in a few regions only: `aws-us-east-1`, `aws-us-east-2`, `aws-eu-central-1` or `aws-ap-southeast-1`. Pick the one closest to you:

```bash
neon link --project-name ownmind --region-id aws-eu-central-1 -y
```

This creates the project and writes its connection details to `.env.local` (git-ignored). If you belong to several Neon organizations, `-y` prints their ids instead: re-run with `--org-id <id>`.

#### 3. Create the memory table

```bash
npm run setup-db
```

#### 4. Create your secret key

```bash
npm run keygen
```

This adds a random `MEMORY_API_KEY` to `.env.local`. Every AI tool sends it to prove it's you. Never commit or share it.

Want the [web UI](#web-ui)? Add a password of 12 or more characters to `.env.local` too:

```
UI_PASSWORD=pick-a-long-password-here
```

#### 5. Deploy

```bash
npm run deploy
```

The server is live about 20 seconds after the command finishes.

#### 6. Connect your AI tools

The `ownmind` command does this for you. Install it and log in once:

```bash
npm install -g github:aNasiusA/ownmind
npm run connect-info   # prints your server URL; copy the one ending in ?key=...
ownmind login           # paste that URL
```

Then add OwnMind to each tool:

```bash
ownmind add claude-code   # Claude Code, for every project
ownmind add vscode        # VS Code / GitHub Copilot
ownmind add cursor        # Cursor
ownmind connect           # setups for everything else, with your key hidden
```

`ownmind connect <tool> --copy` puts a ready-to-paste setup on your clipboard without printing your key, so it's safe to run while sharing your screen. See [Command line](#command-line) for everything else it does.

To do it by hand instead, `npm run connect-info` prints ready-to-paste settings for each kind of client (they contain your key, so treat the output like a password).

**Claude Code:** run the `claude mcp add ...` line it prints. `--scope user` makes it available in every project.

**claude.ai (web, desktop and mobile):** Settings → Connectors → *Add custom connector*. Name it `OwnMind` and paste the URL that ends in `?key=...`. Leave the OAuth fields empty. It then follows your account to the Claude desktop and mobile apps. In each chat, make sure it's switched on in the tools menu.

**Cursor, VS Code, Windsurf and other clients that accept headers:** add an HTTP / streamable-HTTP MCP server with the URL and the header `Authorization: Bearer <your key>`. For example, Cursor's `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ownmind": {
      "url": "https://<your-function-url>/mcp",
      "headers": { "Authorization": "Bearer <your key>" }
    }
  }
}
```

**Anything else:** any client that supports remote MCP over HTTP works. If it can only take a URL, use the `?key=` form.

#### 7. Make sure your AI actually uses it

The server's tool descriptions already tell AIs to load your profile at the start of each chat. Two tools need an extra nudge because they load their own built-in memory first:

- **claude.ai:** its built-in memory is loaded into every chat before any tool runs, so Claude may answer from that instead. Turn it into a signpost: in a new chat, say *"Replace your saved memories about me with one rule: at the start of every chat call OwnMind's get_profile, call recall before answering anything about me, and save new facts with OwnMind's remember instead of your built-in memory."* Or turn built-in memory off under Settings → Capabilities.
- **Claude Code:** optionally add the same rule to `~/.claude/CLAUDE.md`.

Test it with *"What do you know about me?"* in a new chat. You should see it call `get_profile`.

## Bring your existing memories over

Ask each AI you've used:

> List everything you remember about me, as plain bullet points grouped by topic. Include preferences, how I like you to work, projects and personal details.

Then paste the lists into a chat with any connected AI and ask it to save them with `remember`, checking `recall` first to avoid duplicates. Review the result in Obsidian or with `list_memories`.

## Tools

| Tool | What it does |
|---|---|
| `get_profile` | Loads who you are, your preferences and standing rules for how to work with you. Called at the start of each chat, with a one-line `context` of what the chat is about. To save tokens it sends your important rules in full (lower-importance rules only when the chat is about their topic), core facts and memories that match the context as one-line pointers, and everything else as titles only. Only rules you stated count: one an AI inferred is shown as unconfirmed, never loaded in full. |
| `recall` | Searches by words and optionally by meaning, with fuzzy matching for typos, and returns one-line pointers: id, title and the start of the text. Takes up to 4 `alternatives` (synonyms or other phrasings) in the same call. Optional category and tag filters. |
| `get_memory` | Reads memories in full by id, so an AI only loads the ones it needs. |
| `remember` | Saves one fact with a short title, category, tags, importance (1-5), the name of the tool saving it, and whether you said it (`stated`) or the AI worked it out (`inferred`). Warns about near-duplicates. Takes `replaces`, the ids of memories the new fact contradicts (see [Conflicts](#conflicts)). |
| `update_memory` | Changes an existing memory by id. Also takes `replaces`. |
| `forget` | Archives a memory and records why. Every tool stops seeing it, but it can be restored. |
| `list_memories` | Browses memories by category or tag, for reviews and clean-ups. |

Memory categories: `user` (who you are), `preference` (how you like things), `feedback` (corrections on how an AI should work with you), `project` (ongoing work and goals), `reference` (links, accounts, where things live) and `fact` (anything else).

## Command line

`ownmind` connects your tools and lets you use your memory from a terminal. It has no dependencies beyond Node 22, and keeps your URL and key in `~/.config/ownmind/config.json`, readable only by you.

| Command | What it does |
|---|---|
| `ownmind init [folder]` | Creates your own server on Neon from start to finish (see [Quick setup](#quick-setup)). Safe to run again. `--region` skips the region question. |
| `ownmind update [folder]` | Brings your server up to the version of the CLI: new code, database upgrades, deploy. Finds the folder `init` made on its own. |
| `ownmind sync obsidian [vault]` | Sets up the two-way [Obsidian sync](#obsidian-sync-optional) from start to finish. |
| `ownmind login` | Saves your server URL and key (the key is typed hidden). `--from-env-local` reads them from your own deployment (run it in your OwnMind folder); `--from-claude-code` reuses the setup already in Claude Code. |
| `ownmind status` | Checks the server and counts your memories. |
| `ownmind connect [tool]` | Shows the setup for a tool with the key hidden. `--copy` puts the full setup on your clipboard; `--show-key` prints it. |
| `ownmind add <tool>` | Installs OwnMind into `vscode`, `cursor` or `claude-code` directly. Other servers in their config are kept, and the old file is saved as `.bak`. For `claude-code` it also installs the `/ownmind-consolidate` skill (see [Consolidation](#consolidation)). |
| `ownmind recall <query>` | Searches your memory. `--also a,b` adds other phrasings. |
| `ownmind get <id...>` | Reads memories in full, e.g. `ownmind get 42 57`. |
| `ownmind remember <text>` | Saves a fact. Options: `--title`, `--category`, `--tags a,b`, `--importance 1-5`. |
| `ownmind list` | Shows the newest memories. Options: `--category`, `--tag`, `--limit`. |
| `ownmind profile [context]` | Shows what every AI loads at the start of a chat, e.g. `ownmind profile "fixing a Hono route"`. |
| `ownmind forget <id>` | Archives a memory. |
| `ownmind consolidate` | Lists pairs of memories that may contradict each other, for an AI to check (see [Consolidation](#consolidation)). `--json` for scripts, `--all` to ignore the last check, `--done <time>` to mark them checked. |
| `ownmind embeddings` | Shows whether [search by meaning](#search-by-meaning-optional) is on and how many memories are ready. `on` and `off` switch it (and deploy); `fill` prepares any memories still waiting. |
| `ownmind ui` | Opens the [web UI](#web-ui) in your browser. |
| `ownmind ui password` | Changes the web UI password (typed hidden, twice). `--password-stdin` reads it from a pipe instead. |
| `ownmind logout` | Removes the saved key from this computer. |

Tools for `connect`: `vscode` (or `copilot`), `cursor`, `windsurf`, `claude-code`, `claude-ai` and `other`. Set `OWNMIND_URL` and `OWNMIND_KEY` to override the saved login, for example in scripts.

## Web UI

Your server has a small web app at `/app`. Run `ownmind ui` to open it in your browser. It is off until it has a password: run `ownmind ui password`, or set `UI_PASSWORD` in `.env.local` and run `npm run deploy`.

| Screen | What you can do |
|---|---|
| **All memories** | Search, filter by category, stated or inferred, source and importance, and sort. Press `/` to jump to search. |
| **Memory** | Edit the title, text, category, tags, importance, and whether you said it or an AI inferred it. Archive it. |
| **Review** | Settle conflicts: keep the first memory, use the newer one, keep both, or edit them into one. The one you don't keep is archived. |
| **Archive** | See why each memory was archived and restore it. |

The web UI has its own password, separate from the API key your AI tools use. `ownmind ui password` changes it from any computer where the CLI is logged in, with no redeploy. It is stored as a scrypt hash in your database and from then on is used instead of `UI_PASSWORD`. Sessions last 12 hours, or 30 days if you tick "Keep me signed in". Changing the password or rotating the API key signs everyone out.

Every memory has a provenance: `stated` (you said it) or `inferred` (an AI worked it out). When you upgrade, `npm run setup-db` marks existing feedback, preferences and importance-5 memories as stated and the rest as inferred. Fix any that are wrong in the web UI.

## Obsidian sync (optional)

A small script keeps a folder in your vault and the database in step, both ways, every 5 minutes.

| In Obsidian you... | Every connected AI then... |
|---|---|
| edit a note | sees the corrected memory |
| rename a note | sees the new title |
| drag a note to another folder | sees the new category |
| create a note in a category folder | learns a new memory |
| delete a note | forgets it (archived, recoverable) |

It works the other way too: when an AI saves something, a note appears, and when an AI forgets something, its note goes to Obsidian's trash. Each note shows id, category, importance, tags, source and dates as properties, and gets `[[links]]` to related memories so they show up in graph view. An `_Overview.md` dashboard uses the Dataview plugin if you have it.

### Set it up

```bash
ownmind sync obsidian
```

It finds your Obsidian vault (or pass one: `ownmind sync obsidian --vault /path/to/MyVault`), creates the limited `memory_sync` database login (it can read, add and edit memories, but can't delete anything), installs the sync in `obsidian-sync/` inside your OwnMind folder, runs it once, and schedules it every 5 minutes. Notes go in an `OwnMind` folder in the vault. Safe to run again. `--no-schedule` skips the schedule.

- **macOS:** a LaunchAgent runs it every 5 minutes and at login. Pause it with `launchctl bootout gui/$(id -u)/local.ownmind.sync`.
- **Linux:** the command prints a cron line to add.
- **Windows:** the command prints what to run in a Task Scheduler task.

`ownmind update` keeps the sync script up to date.

<details><summary>Or set it up by hand</summary>

From a clone of this repository:

```bash
neon roles create --name memory_sync
npm run setup-db -- --sync-role
neon connection-string --role-name memory_sync --database-name neondb
cd obsidian-sync && npm install && cp .env.example .env
```

Set `DATABASE_URL` in `.env` (change `sslmode=require` to `sslmode=verify-full`) and `VAULT_DIR` to a folder inside your vault, then `npm run preview`, `npm run sync`, and `./install-macos.sh` (or a cron or Task Scheduler entry).

</details>

### Good to know

- **Conflicts:** if you and an AI change the same memory between two syncs, your Obsidian edit wins.
- **Generated lines:** text below the `%% ownmind ... %%` line in a note (the related links) is regenerated on every sync, so edits there are not saved.
- **Ignored files:** files starting with `_` (like `_Overview.md`) and files directly in the memory folder's root are not memories.
- **Safety:** if more than 30% of synced notes vanish at once (vault moved, iCloud hiccup), deletions are skipped for that run. Notes that iCloud has offloaded from your device are left alone.
- **Where it runs:** the sync runs on your computer. While it's off, edits wait until it's back on. The memory server itself is always available to your AI tools.

## Notion sync (optional)

The same idea as the Obsidian sync, for a Notion database. Every memory is a row with its name, the memory text, category, tags, importance, source and last update. A small script keeps it and the database in step, both ways, every 5 minutes.

| In Notion you... | Every connected AI then... |
|---|---|
| edit a row's Memory, Category, Tags or Importance | sees the corrected memory |
| rename a row | sees the new title |
| add a row with some Memory text | learns a new memory |
| delete a row | forgets it (archived, recoverable) |

When an AI saves something, a row appears, and when an AI forgets something, its row goes to Notion's trash. You can use Notion's own views, filters and sorts on the database however you like. You can run the Obsidian and Notion syncs side by side.

### Set it up

1. **Create a limited database login**, as in step 1 of [the Obsidian sync](#set-it-up). If you already made one for Obsidian, use the same connection string.

2. **Create a Notion integration:** go to [notion.so/profile/integrations](https://www.notion.so/profile/integrations), create an **internal** integration for your workspace, and copy its secret.

3. **Share a page with it:** make a page for OwnMind in Notion (or pick an existing one), then **⋯ → Connections** and add your integration. Copy the page's ID: the 32 characters at the end of its link.

4. **Configure the sync:**

   ```bash
   cd notion-sync
   npm install
   cp .env.example .env
   ```

   In `.env`, set `DATABASE_URL` to the connection string (with `sslmode=verify-full`), `NOTION_TOKEN` to the integration secret, and `NOTION_PARENT_PAGE_ID` to the page ID. The first sync creates a **OwnMind** database inside that page. To use a database you already have instead, set `NOTION_DATABASE_ID`; missing columns are added for you.

5. **Preview, then run it once:**

   ```bash
   npm run preview   # shows what it would do, changes nothing
   npm run sync
   ```

6. **Run it automatically**, the same way as the Obsidian sync: `./install-macos.sh` on macOS, a cron entry on Linux (`*/5 * * * * cd /path/to/ownmind/notion-sync && node sync.mjs >> sync.log 2>&1`), or a Task Scheduler task on Windows.

### Good to know

- **Conflicts:** if you and an AI change the same memory between two syncs, your Notion edit wins.
- **Leave the OwnMind ID column alone.** It links each row to its memory. A row without one is treated as new.
- **Safety:** if more than 30% of synced rows vanish at once (database moved, integration unshared), deletions are skipped for that run. A row moved out of the database stops syncing but its memory is kept.
- **Speed:** Notion allows about 3 requests a second, so the first sync of a few hundred memories takes a couple of minutes. Later syncs only touch what changed.

## Conflicts

OwnMind can tell that two memories share a topic, but not that they disagree, so the AI saving a memory says which ones it contradicts (`replaces`). Your rules then pick the winner:

| New memory vs. the one it contradicts | What happens |
|---|---|
| Both stated, or both inferred | The newer one wins. |
| New is stated, old is inferred | The new one wins. |
| New is inferred, old is stated, importance 1-3 | The stated one stays; the new one is archived and the AI is told to ask you. |
| New is inferred, old is stated, importance 4-5 | It goes to **Review** in the web UI. The stated one stays in use, and the new one is left out of `recall` and the profile until you decide. |

Importance is the higher of the two, and `user` and `preference` memories always count as 4 or more. The one that loses is archived, never deleted, and every decision is listed under Review's settled tab.

## Consolidation

The conflict rules only see contradictions an AI declares while saving. To catch ones already in your memory, `ownmind consolidate` lists pairs of memories that share a topic (by text similarity, or a weaker similarity plus 3 shared tags). After the first run, it only lists pairs where a memory changed since the last check, and pairs already settled by the conflict rules never come back.

Checking the pairs needs an AI. In Claude Code, `ownmind add claude-code` installs the `ownmind-consolidate` skill: type `/ownmind-consolidate`, or ask it to consolidate your memories. Run `ownmind add claude-code` again after updating the CLI to get the latest version of the skill. It costs nothing in chats that don't use it.

For any other AI tool that has OwnMind connected and can run commands, give it these instructions, by hand or as a scheduled task:

```text
Consolidate my OwnMind memories.
1. Run `ownmind consolidate --json`. If there are no pairs, stop.
2. For each pair, compare the two memories and decide:
   - Contradiction (both can't be true now, e.g. a changed address or a reversed preference):
     call OwnMind's update_memory on the memory that is true now (usually the newer one)
     with replaces: [the other id]. The conflict rules decide what happens.
   - Duplicate (one says everything the other says): the same, keeping the more complete one.
   - Anything else, or unsure: leave both.
   Never edit content, call forget or change provenance.
3. Run `ownmind consolidate --done <checked_until from step 1>`.
4. Reply with one line per change: the ids, your decision and what OwnMind said.
```

The conflict rules still protect what you said: an inferred memory can't replace a stated one without your review.

## Search

`recall` uses Postgres full-text search (with stemming, so "deploying" matches "deploy") ranked together with trigram similarity, then falls back to word-by-word fuzzy matching so typos like "cofee" still find "coffee". For multi-word queries the fuzzy fallback requires at least two distinct terms and at least half of the terms it checks. Short queries allow a weaker second match to accommodate typos. To find related memories without embeddings, it leans on the AI at both ends: `recall` takes synonyms and other phrasings in one call, and `remember` asks for a few search words the text doesn't use as tags, so "workout plan" can find a memory tagged `gym`.

Word search alone can miss related memories with no shared words. For example, "what do I drink in the morning" won't find "prefers oat milk flat whites". For that, turn on search by meaning.

### Search by meaning (optional)

This uses embeddings: numbers that stand for what a text means, so related texts can be matched even when they share no words. They're made by [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/) with your own free Cloudflare account, and stored in your database with [pgvector](https://neon.com/docs/extensions/pgvector).

**It's off by default because it sends your data to Cloudflare:** the title, text and tags of every active memory, and every search. Cloudflare [says](https://developers.cloudflare.com/workers-ai/platform/data-usage/) it doesn't keep this or train on it.

1. In the Cloudflare dashboard, open [Workers AI](https://dash.cloudflare.com/?to=/:account/ai/workers-ai), choose **Use REST API**, and create a Workers AI API token. Copy the token and your account ID.
2. Run `ownmind embeddings on` and paste them in.

That checks the token, saves both to `.env.local`, upgrades the database, deploys, and prepares the memories you already have. From then on:

- **New and edited memories** are done as they're saved. Edits made in Obsidian or Notion are picked up a few at a time during later searches, or all at once with `ownmind embeddings fill`.
- **Results from both searches are combined**, so exact words and names still work.
- **If Cloudflare is down or your daily allowance runs out**, saving still works and search uses words alone until it's back.
- **Cost:** the free plan's 10,000 neurons a day cover about 65 million tokens with this model (as of December 2026); 140 memories take roughly 15,000. The allowance is shared with anything else you run on Workers AI. Each memory takes about 3 KB more storage.
- **Speed:** each search and save waits for a reply from Cloudflare, usually under a second.

`ownmind embeddings off` turns it off again. To delete the embeddings too, run `DELETE FROM memory_embeddings;` in your database.

By hand: set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in `.env.local`, run `npm run setup-db` and `npm run deploy`, then `ownmind embeddings fill`.

### Measuring search

`npm run bench:search` (in a clone of this repository) runs a list of searches against your database and reports how often the right memory came up, and how high. Copy `bench/search.example.json` to `bench/search.local.json`, which is git-ignored, and fill it with your own searches and memory ids. Save a run with `-- --save baseline` before changing anything, and later runs are compared with it.

Use `npm run bench:search -- --words-only` to isolate word matching. This mode skips Cloudflare requests and embedding refreshes and saves separate `search-words-*` reports. It still queries your database.

## Security and privacy

- **Your data stays in your database.** The server never sends memories anywhere except to the client that asked, unless you turn on [search by meaning](#search-by-meaning-optional), which sends them and your searches to Cloudflare. The AI tools you connect do see the memories they read, under their own privacy terms.
- **Logs hold no memories.** Each tool call writes one line to your function's logs: the tool's name, the calling app and the response size. What was asked and what came back are never logged.
- **One secret key** protects the server: compared in constant time, minimum 32 characters, accepted as `Authorization: Bearer`, an `x-api-key` header, or a `?key=` URL parameter for clients that can't send headers. Prefer headers where you can. A URL with the key in it is a password.
- **Rotate the key** if it leaks, for example on a screen recording. See [Rotating your key](#rotating-your-key).
- **Never store secrets.** The server tells AIs not to save passwords or API keys, but they can make mistakes, so review your memories now and then (Obsidian or Notion makes this easy).
- **Nothing is destroyed by tools:** `forget` archives. To permanently delete archived memories, run `DELETE FROM memories WHERE archived_at IS NOT NULL;` yourself.
- **The web UI** uses its own password (12+ characters, set with `ownmind ui password` and stored as a scrypt hash, or `UI_PASSWORD`) and an HttpOnly, signed session cookie. Changing it needs your API key. Its forms only accept requests from your own server, and its pages can't be framed or cached.
- **Least privilege:** the Obsidian and Notion syncs' database login can't delete rows or read other tables. The Notion integration only sees the pages you share with it.

### Rotating your key

Run these in your OwnMind folder:

```bash
npm run keygen -- --rotate     # writes a new key to .env.local; the old one still works for now
npm run deploy                 # the server switches to the new key; the old one stops working
ownmind login --from-env-local  # the CLI picks up the new key
ownmind add claude-code         # reconnect each tool you use
ownmind add vscode
ownmind add cursor
ownmind connect claude-ai --copy   # then remove and re-add your OwnMind connector on claude.ai with this URL
```

Tools you haven't reconnected get `401 Unauthorized` until you do. The Obsidian and Notion syncs use their own database login, not this key, so they keep working.

## Updating

```bash
npm install -g github:aNasiusA/ownmind
ownmind update
```

`ownmind update` puts the new server code in your folder, upgrades the database (safe to re-run) and deploys. Your `.env.local` and memories are kept, but don't edit the files in `src`, `db` or `scripts`: they're replaced. If your folder is a git clone, it runs `git pull` instead.

### Coming from Mnemon

OwnMind was called Mnemon until version 2.0. Your server, database and memories don't change, and every connected AI tool keeps working, because the URL and key stay the same.

- **The command is now `ownmind`.** Run `npm install -g github:aNasiusA/ownmind` (or `npm link` again in your clone). Your saved login moves from `~/.config/mnemon` to `~/.config/ownmind` the first time you run it, and `MNEMON_URL` and `MNEMON_KEY` still work.
- **Tool setups:** `ownmind add <tool>` replaces the old `mnemon` entry with an `ownmind` one. The old entries keep working if you leave them.
- **Obsidian and Notion sync:** nothing to do. Notes with the old marker line are still read, and the Notion `Mnemon ID` column is renamed to `OwnMind ID` on the next sync. On macOS, run `./install-macos.sh` again to swap the scheduled job to the new name.
- **Web UI:** you'll be asked to sign in once more.

## Troubleshooting

| Problem | Fix |
|---|---|
| `401 Unauthorized` | The key in your client doesn't match `MEMORY_API_KEY`, often after a key rotation. Run `ownmind add <tool>` again, or `npm run connect-info` and re-paste. |
| A change you just deployed doesn't show | New versions take about 20 seconds to go live after `npm run deploy`. |
| `password authentication failed` when running scripts | Your Neon password changed (for example after a reset in the console). Run `neon env pull` to refresh `.env.local`. The deployed server gets fresh credentials automatically. |
| Neon says Functions aren't available | The project is in a region without Functions. Create it in one of the regions listed in step 2. |
| HTTP 402 from Neon | A free-plan monthly limit was reached. It resets next month. Very unlikely for personal use. |
| The AI answers without using memory | See [step 7](#7-make-sure-your-ai-actually-uses-it). Also check the connector is switched on in that chat. |
| Search by meaning finds nothing extra | Run `ownmind embeddings` to see if it's on and how many memories are ready, and `ownmind embeddings fill` to do the rest: it says what's wrong if Cloudflare refuses. |
| Obsidian notes aren't updating | Check `obsidian-sync/sync.log`. Run `npm run sync` in `obsidian-sync` to see errors directly. |
| Notion rows aren't updating | Check `notion-sync/sync.log`. `Notion ... 404` means the page or database isn't shared with your integration: open it in Notion, then **⋯ → Connections** and add it. |

## Roadmap ideas

- OAuth sign-in, so clients like claude.ai don't need the key in the URL

Contributions welcome. Open an issue or a pull request.

## License

[MIT](LICENSE)
