# AGENTS.md

H2G2 (Hitchhiker's Guide to the Galaxy) builds **dynamic notebooks**: structured, evolving learning guides on any topic. See `README.md` for the vision and `framework/FORMAT.md` for the exact file format and rendering primitives.

## Using the framework

```bash
git submodule update --init   # once: the AgentApps framework v2 (agentapps_framework/)
npm install            # once (Node 24.2+)
npm start              # http://127.0.0.1:4242  (PORT/HOST env vars to change)
npm run cmux           # the same inside a Cmux terminal, with the notebooks in a Cmux browser beside it
npm run dummy          # same on fake notebooks + an offline dummy agent, port 14242 (README: "Test locally with dummy data")
npm run app            # the desktop app (Electron): same pages in a native window; app:dummy for the dummy data,
                       # app:build for dist/desktop/.../H2G2.app (README: "Desktop app")
```

- **Library** `/` — notebooks as covers on a shelf, with search (`/`), sort (recently opened, title, progress) and a **Continue reading** row. **New notebook** (⌘N) asks for a title and a first question. Each cover has a **⋯** menu (also on right-click): open, open in a new window, edit title and description, tags, move (Local / Saved / Shared and folder), sync, Show in Finder (desktop app), archive (sets `"archived": true` in `notebook.json`; archived notebooks are under **Archived**, where they can be restored). **New folder** makes a folder (one level deep). A folder is one thing across places: it holds Local, Saved and Shared notebooks alike (its directory appears in a place when one of that place's notebooks goes in). Click a folder to browse it, rename it from its ⋯ menu (everywhere it exists), and move a notebook into one by dragging its cover onto the folder or from the Move dialog (a notebook keeps its folder when moved between places). The **+** under a cover opens a tag picker (create a tag, or search existing ones); tags show as `#tag` and the tag row above the shelf shows notebooks with any selected tag (none selected = all).
- **Notebook** `/notebooks/<name>/` — paper pages with page turns, an outline that follows the reading position, read/unread checkboxes, find in chapter (⌘F), and a sticky-note composer on every page (plus a ✎ per topic) to ask the ACP agent for: *new chapter · add topic · change this chapter · just answer*, with *change the framework* under **More**. Agent progress streams into the **Agent** panel (⌘J; docked beside the page on a wide window), which has a follow-up chat box: it continues the same agent session (context kept for 2 h idle), and the agent either answers or edits the chapter (mode `followup`). The reader reopens a notebook where you left it. Pages live-reload when files change.
- **Lesson from a free book** (library toolbar, book icon in a notebook) — reads the page of a free book open in a Cmux browser tab and asks the agent for one lesson from it (mode `lesson`). Only pages anyone can read without signing in; the page's text goes into the prompt and is never written to disk. README: "Lessons from a free book open in Cmux".
- **Settings** `/settings` (⌘,) — Appearance, default ACP agent, per-machine command overrides, connection test, Saved and Shared repos, permission mode (ask / auto), keyboard shortcuts.
- **Everywhere** — ⌘K opens the command palette (commands, notebooks, and the open notebook's chapters and topics); `?` lists the keyboard shortcuts.
- **CLI** (agents should use it for structure): `node framework/cli.mjs new|chapter|plan|ref|validate|toc|list|tag|untag|archive|unarchive|place|folder` — run with no args for help.

## Notebook anatomy

`notebooks/<name>/` contains `notebook.json` (title, description, scope `general|org`), `toc.json` (ordered chapter tree; entries with `"status": "planned"` are the not-yet-written learning plan), `references.json` (categorised sources), `chapters/<id>.md`, and `assets/`. `## ` headings are **topics** (each gets a read checkbox), so make each one self-contained.

## Two agent roles

- **Primary agent** (opened in this repo by the user): creates a notebook and its first chapter.
- **ACP agent** (Rovo, Codex, Pi, Fx, Claude… picked in the viewer): started by the server **in the repo root**, so it reads this file. Every request names the target notebook — only modify `notebooks/<that-name>/` unless the request is a framework change.

## Creating a notebook (primary agent)

**The first request produces exactly three things:**
1. **A table of contents that is an ideal learning plan**: chapter 1 (written) followed by **planned** chapters, typically 5–10, ordered from fundamentals to advanced. Planned chapters have a title and a one-line summary but no file; the viewer shows them greyed out as "planned".
2. **The first chapter**, answering the user's initial question.
3. **References for that chapter only.**

Do not write more than one chapter. The plan is a living proposal: at the end of each chapter the reader asks for what they want next, and agents then write a planned chapter (promoting it), or add, rename, reorder or drop planned entries to follow the reader's direction.

1. Decide scope: **general** or **org**. If unclear, ask the user.
2. `node framework/cli.mjs new <name> --title "…" --scope general|org --description "…"`
3. Research (sources below), then `node framework/cli.mjs chapter <name> --title "…"` and write **only** the first chapter, answering the user's initial question.
4. Lay out the learning plan: `node framework/cli.mjs plan <name> --title "…" --summary "…"` for each planned chapter, in reading order.
5. Add each source used by that chapter: `node framework/cli.mjs ref <name> --category "…" --title "…" --url … --source … --chapter <id>`; cite as `[@id]`.
6. `node framework/cli.mjs validate <name>` — fix every error. Tell the user to open `/notebooks/<name>/`.

## Adding to a notebook (ACP agent)

One request = one change: a single new chapter, a single topic, or one edit. Never generate several chapters in one go. If the request matches a planned chapter, write that one: `node framework/cli.mjs chapter <name> --id <planned-id>` promotes it in place. Keep the plan current: add, rename, reorder or drop **planned** entries when the reader's questions change direction, but never delete written chapters. Read the current TOC, write in the requested place (don't just append), keep existing topic headings stable (they key reading progress), add references, validate, and reply with a 2–4 line summary.

## Sources by scope

| Scope | Sources |
|---|---|
| General | Internet |
| Org | Confluence and Teamwork Graph CLI (`twg`) first; internet for public background |

## Chapter guidelines

- Use the primitives in `framework/FORMAT.md`: mermaid / svg (zoomable), `viz` HTML (sandboxed), runnable `python`/`sql`/`js` blocks, callouts, sortable tables, citations.
- Explain → visualise → let the reader explore. End with "Key takeaways".
- Cite every non-obvious claim. Never invent org-specific facts; if a source can't be found, say so.
- Keep chapters focused (5–15 min read); split large topics.

## Changing the framework

Viewer: `framework/viewer/` (no build step, ES modules; new primitives in `js/primitives/`, registered in `primitives/index.js`). Styles are split by page: `css/base.css` (tokens, toolbar, buttons, dialogs, popovers, desktop window chrome; every page), `library.css`, `notebook.css` + `agent.css`, `settings.css`, `palette.css`, and `fonts.css` (bundled fonts). Shared modules: `js/util.js` (`h`, icons, `prefs`), `js/ui.js` (popover, menu, confirm dialog, `data-tip` tooltips), `js/commands.js` (one registry for keyboard shortcuts, the desktop menu bar and the ⌘K palette: a new action is a `registerCommand`), `js/desktop.js` (notifications, dock badge, Show in Finder; no-ops in a browser), `js/boot.js` (theme before first paint). Desktop app: `desktop/` (`main.mjs` starts or joins the server and owns the window and menu bar; a menu item sends a command id that `commands.js` runs; `preload.cjs` is all a page can ask of it). Server: `framework/server/` (session manager; `guard.mjs` applies the framework's rules for who may call the server: this computer's names only, and the API only from H2G2's own pages; `acp-client.mjs` starts agents with the AgentApps framework v2's `AcpClient` from the `agentapps_framework/` submodule, which tracks its `develop` branch; protocol fixes belong there). Free books: `framework/lib/free-books.mjs` (tabs, the free-to-read check), `framework/lib/cmux.mjs` (the `cmux` command), `framework/free-books.json` (the list the dialog offers; check the licence before adding one). Prompts: `framework/prompts/`. Document any new primitive in `framework/FORMAT.md`. Run `npm test` after lib/server changes.
