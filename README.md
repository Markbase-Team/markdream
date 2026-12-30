# Markdream

**Agent memory from your team's documents, and where those documents disagree.**

Point Markdream at a folder of markdown, or at an Obsidian vault. An agent reads it and writes:

- **Topic pages for agents.** Every line cites the passage it came from, and code checks that the passage is there.
- **Where two documents can't both be true**, with the exact words on both sides.

It never changes the documents in your folder. It is the engine behind [Markbase](https://markbase.so), which adds the shared workspace: live editing, review and connectors.

## Quick start

Markdream is not on npm yet. You need Node 22.13 or later, and an [API key](https://platform.claude.com/docs/en/get-api-key) for Claude:

```bash
git clone https://github.com/Markbase-Team/markdream.git
cd markdream
npm ci
export ANTHROPIC_API_KEY=...            # or sign in with `ant auth login`
npm run markdream -- examples/billing   # five short documents that disagree in places
```

It writes to `examples/billing/_agents`: read `_findings.md` and `_index.md` there. Then give it a folder of your own:

```bash
npm run markdream -- ~/Notes            # memory goes to ~/Notes/_agents
```

What it reads is sent to the model you choose, and a run spends at most $5 unless you say otherwise with `--limit`.

No API key? Add `--claude-code`: each request then goes through the [Claude Code](https://claude.com/claude-code) on your computer, as it is signed in, and counts toward that account's usage. That is for your own use on your own computer: Anthropic asks anyone who runs Claude for other people to [use an API key](https://code.claude.com/docs/en/legal-and-compliance).

| Command | Options |
|---|---|
| `markdream <folder>` | `--limit <dollars>` (default 5), `--exclude <path>`, `--out <dir>` |
| `markdream markbase [vault]` | `--limit <dollars>`, `--at <address>` (a Markbase of your own), `--sign-out` |
| `markdream check [folder]` | `--json`, `--strict` (exit 1 when anything is found, for CI), `--max-pairs <n>` (stop after comparing about n pairs; the rest wait for the next run) |
| `markdream dream [folder]` | `--out <dir>`, `--index-budget <n>`, `--lint` |

All read only what changed since the last run.

## A folder: `markdream <folder>`

An agent is told what changed since the last run, and decides what to open. It files what it learns on topic pages, keeps an `_index.md` to read at the start of a session, and reports where documents disagree.

```bash
npm run markdream -- ~/Notes --exclude Private --limit 5
```

- **It cannot change your documents.** It has no tool for that. Everything it writes goes to the memory folder.
- **A limit you set.** `--limit` is the most dollars one run may spend, 5 when you give none. What it does not get to waits for the next run. Stop it with Ctrl+C and it finishes the document it is on, and saves what it has.
- **Few pages, and short ones.** A page is made only for a topic that is spread over several documents, and holds at most 40 lines: decisions in force and why, what would mislead someone who missed a change, and what several documents rely on. Where one document says it all, the index leads there. At the end of a run all pages are looked at together, to merge, shorten and put away.
- **`_findings.md`** lists where documents disagree, with both passages and what the wrong one should say. Correct the document, and the entry goes at the next run. A document that another one replaced is listed once, as a whole, and not passage by passage.
- **The newer decision stands,** even when it is in a change nobody has accepted yet: the finding then says so.
- **`--exclude <path>`** keeps it from reading a folder or a file. Exclude one it has read before, and what it said is taken out of memory too, without asking a model.
- **Moved files keep their place.** Rename or move a document and the pages that cite it are pointed at its new path.
- **Your edits stay.** It never drops a line you wrote on a page, and never makes a page again that you deleted. Pages that were merged or put away are in `_archive/`.
- **A copy of what it read** is kept in `<memory>/.dream/read/`, so the next run can see what changed. Leave the memory folder out of anything you share if the documents are private.

**Obsidian** vaults work as they are. Notes go by the names of their files, `.obsidian`, `.trash` and Excalidraw drawings are left out, and so is what you list under Settings, Files and links, Excluded files. A page never takes the name of one of your notes, so your `[[links]]` still open what they did.

**Another model.** The agent works through the [Vercel AI SDK](https://ai-sdk.dev), so it can use a model of another company, or one on your own computer, behind any API like OpenAI's:

```bash
export MARKDREAM_AGENT_URL=http://localhost:11434/v1 MARKDREAM_AGENT_MODEL=qwen3 MARKDREAM_AGENT_PRICE=0,0
```

The price is dollars for a million tokens in and out, and in again from the cache when that is cheaper. It is needed to hold a run to its limit. `MARKDREAM_AGENT_KEY` is the API's key, if it has one. Claude Sonnet is the default, and what the prompts were written for.

`markdream dream` keeps its memory in another form, so it needs a folder of its own (`--out`).

## A vault in Markbase: `markdream markbase`

The same agent, over a vault you own on [markbase.so](https://markbase.so), on your computer and with your model:

```bash
npm run markdream -- markbase "Team notes"
```

- **You sign in in the browser** the first time. Markbase gives this computer a key, kept in `~/.markdream/keys.json` where only you can read it. `--sign-out` forgets it, and you can revoke it in Markbase under API keys.
- **What it finds is saved in the vault.** An outdated passage in a document is corrected as a tracked change, which you can accept or reject, and what only you can decide is marked in the documents that disagree. It writes no topic pages: one index, `__index__`, says where to look for what.
- **What it reads:** everything but the Private folder in a vault of your own, and only the Knowledge folder in a team's.
- **Stopped or cut off,** it loses nothing. Ctrl+C saves what it was through with. After a crash, run it again within a day and it goes on where it was. Until a run is saved, its work is in `~/.markdream/runs/`, and it is deleted then.

## Only what disagrees: `markdream check`

```
Outdated: The pricing policy moves the annual discount to 15% from January.
  outdated sales/playbook.md:5 (Sales playbook)
           "Offer the annual plan with a 20% discount"
  newer    finance/pricing-policy.md:8 (Pricing policy)
           "the annual plan discount is 15%"
  should say
           "Offer the annual plan with a 15% discount"

1 found: 0 in conflict, 1 outdated.
```

A stale doc used to mislead a few people. Now agents read it thousands of times a day: they quote the old discount to customers and copy the old default into new services.

1. **Pick.** For each document that changed, the model reads it with a catalog of the others (title, date, opening lines) and picks up to 5 that could state the same facts. A document it disagreed with before is always read again.
2. **Compare.** The model reads the two whole documents side by side, so a heading or a sentence that sets the scope is seen. Different scopes, and different times, are not a contradiction. A deprecated document, or a recorded decision, makes the other side outdated.
3. **Trace.** Each finding must quote both documents. A quote that is not in its document drops the finding. When a document says the same value in more than one place, the finding lists the others too (`also`).
4. **Correct.** An outdated passage comes with what it should say, to put in its place. Each side of a conflict comes with what it should say if the other stands, for a person to pick from. A correction is left out when a new sentence would not put the document right, when the passage is in the document twice, or when it holds a number the other document does not. Then the model reads each correction in its whole document, and one that would leave the rest of the document saying the old thing is left out too. A passage gets one correction at most, and none while it is also in a conflict. Markdream never applies it.
5. **Wait for the day.** A change that takes effect later ("from January 1") is listed apart, with its day and its correction, until that day comes. Both documents are right until then. A run on or after the day reports it with the rest, whether or not a document changed.
6. **Mark the pages.** When the dream's memory is there too, a page that rests on a passage another document disagrees with, or on another place that says the same, gets a line above every such line, with the other document's words: "Out of date", "Disputed, ask a person" or "Changes on 2027-01-01". It goes when the disagreement does. A line that rests on a change nobody has accepted yet says "Not accepted yet".
7. **Remember.** Fingerprints of the documents and the passages that disagree are kept in `<folder>/.markdream/check.json`; whole documents are not. An unchanged document costs nothing, and two documents are compared again only when one of them changed. A disagreement goes away when either side is fixed. Cache that folder in CI.

## In fixed steps: `markdream dream`

The same memory without an agent: code decides what is read, and a model does each step. It has settings the agent does not, such as pinned pages and lint.

`markdream dream [folder] --out <dir>` builds memory for agents from the team's documents, the way a dream consolidates a day.

- **Anchored documents are only read.** The documents are the team's. The dream never writes them; it writes only the memory folder (default `<folder>/_agents`, which is left out of what it reads).
- **Topic pages the model writes.** A changed document gets one call to pick the pages it touches, then a call per few pages to edit them, shown what changed. The call returns line edits (add, replace, move to History) and code makes them, so it costs what is new, not the whole page. A document whose filing fails partway is filed again on the next run; until then its text is kept, so the pages it already wrote still check against it. Pages are plain markdown files with front matter (title, description, domain, sources).
- **Every new line cites its passage.** A line the model adds must end with `[title](docId): "exact quote"`, and code checks that the quote is in that document. A line that cites nothing, or a passage that is not there, is thrown away. Headings need no citation. A document whose every line is thrown away is reported as failed, not as one with nothing to say.
- **Readable by people too.** Each page opens with a short summary, one sentence a line so it reads as a paragraph, and every sentence cites its passage like any other line. A note under the title says the page is built from the documents, so people fix a document rather than the page.
- **Pinned pages.** A page people expect but no document may produce (onboarding, say) can be asked for: write `onboarding.md` with a title, a description of what it must cover, and `pinned: true`. The dream routes facts to it and never merges, renames or redescribes it. While no document fills it, the index lists it as not filled yet. Add `kind: guide` for a how-to: the writer keeps its lines as steps in order.
- **Pages are free to edit.** A person or another agent may change a page. Lines already on a page are kept as they are, so the next run builds on the edit. The dream never deletes a page.
- **Only what changed.** An unchanged document costs nothing. When a document changes or is deleted, what it no longer says moves to the page's History ("Was ... until 2026-12-18."), never silently lost.
- **Permanent ids.** Every page has an id that survives a rename, kept in `.dream/state.json` and never in the page, where anyone who edits it could change it. A merged page's record says which page has its lines now.
- **A deleted page stays deleted.** Delete a page's file and the dream does not make that page again. Put the file back and it is the same page.
- **Organized.** After filing, one call merges duplicate pages, splits one that covers several topics (its sections move as they are, to pages of their own), puts away one that nobody needs and nothing links to, renames vague ones, and sets domains and descriptions. A page that moves leaves `MOVED TO [[new-slug]]` where it was, and links in other pages are pointed at its new name.
- **Pages can be brought back.** A page merged or put away is kept as it was in `_archive/`. Move its file back and it is the same page again, and the dream never merges, splits or puts it away again.
- **`_index.md`**, one line per page grouped by domain, with a short preamble on how to use memory. It is meant to be read into every agent session. It stays under `--index-budget` characters (default 6000). Past that, each domain gets its own index under `_index/` and the top index lists the domains.
- **Disagreements are not its job.** When documents disagree, both lines stay on the page with their citations, and the index tells agents to ask a person rather than pick a side. `markdream check` finds them, and marks the pages that have only one of the two.
- **A folder of its own.** The first run refuses a folder that already holds markdown other than pinned pages, so memory can never overwrite a document.
- `log.md` gets one line per run, and `.dream/state.json` holds what the next run needs.

`markdream dream --lint` then checks the whole memory, after the lint step of Karpathy's LLM Wiki, and writes `_lint.md` for people. Code finds links to no page and citations whose passage is no longer in its document. A citation of a document memory has no text for is listed as not checked, not as stale. The model reads the pages, a domain at a time when they do not all fit one call, and names topics with no page and missing links. Links are put right on the pages: one to no page becomes plain words, and a missing one is added to the line that needs it. One a person takes out is not added again. A pinned page with fewer than three cited lines is reported as a gap in the documents: a person writes the document it needs. Where documents disagree is `markdream check`'s to find.

## A vault over HTTP

`VaultAgent` works the same on a vault that is somewhere else. It keeps topic pages only when asked (`pages: true`). `VaultSource` reads it, from whoever answers these calls, as Markbase does. The agent changes nothing there: it returns the pages it wrote and the disagreements it found, for the vault to save.

It asks with `Authorization: Bearer <key>`. A list gives `next`, which is `null` at its end; ask again with `?after=<next>` for the rest.

| Call | Answer |
|---|---|
| `GET {url}/files` | `{files, next}`: every document and dream page it may read. A file is `{id, kind, title, path, opens, updatedAt}`: `kind` is `document` or `page`, a page's `id` is the one the dream gave it, and `opens` is how its text begins |
| `GET {url}/files/:id` | `{id, kind, title, text, acceptedText?, version, updatedAt, findings?, holds?}`. `holds`: a person said it is not out of date as a whole. `410`: a person deleted it, and what it said moves to History. `403` or `404`: it may not be read |
| `GET {url}/files/:id?version=` | The same file with the text it had at that version |

An agent also asks these:

| Call | Answer |
|---|---|
| `GET {url}/changes` | `{files, next}`: what changed since the last run, each a file as above with `state: "changed"`, or `{id, kind, state}` with `deleted` or `refused` (it may not be read any more) |
| `GET {url}/pages` | `{files, next}`: the dream's pages. `deleted: true` on one a person deleted, or that went into another |
| `GET {url}/files?folder=` | `{folders, files, next}`: what is right inside a folder. Empty for the top |
| `POST {url}/search {query, kind?, limit}` | `{files}`, closest first |
| `GET {url}/files/:id/history?before=` | `{events, older?}`, oldest first: `{kind, at, actor: {name}, fields: {version?, text?, gone?}}` |

`findings` in a document's answer are the disagreements of earlier runs that are still open: `{id, reason, quote, other: {id, quote}, newer?}`. `newer` is `this` or `other` when that document plainly replaced the other one. The agent says which of them are over.

## Findings

Findings have one form, whatever found them. `check` finds `conflict` and `outdated`; `lint` finds what is wrong with pages; and the fixed steps say what they did to their own pages. An agent gives `conflict` and `outdated`.

```json
{
  "id": "the same on every run that finds it",
  "kind": "outdated",
  "action": "change",
  "reason": "The runbook gives gpu-1 a new address.",
  "targets": [{ "in": "document", "id": "doc-1", "title": "Fleet",
    "anchor": { "exact": "gpu-1 is at 192.0.2.6", "prefix": "## Hosts ", "suffix": " in rack 4", "line": 12 },
    "newText": "gpu-1 is at 198.51.100.7" }],
  "evidence": [{ "in": "document", "id": "doc-2", "title": "Runbook", "anchor": { "exact": "...", "prefix": "...", "suffix": "...", "line": 40 } }]
}
```

| Action | Kinds | Targets |
|---|---|---|
| `change` | `outdated` | Every passage with the old value. The first has a `newText` when it is safe to put in |
| `change` | `conflict` | The passages of both documents, with what each should say if the other stands. A person picks |
| `change` | `missing_link`, `broken_link` | The line of a page, as it was. Done already |
| `change` | `stale_citation`, `unchecked_citation` | The quote on a page. No `newText`: nothing says what it should be |
| `add` | `missing_page`, `unfilled_page` | None. `title` says what about; the evidence is the pages that mention it. A person writes the document |
| `merge` | `orphan_page` | The page that went, and `into`, the one that has its lines. Done already |
| `split` | `mixed_page` | The page, once for each section that moved, and `into`, its new page. Done already |
| `archive` | `orphan_page` | The page that was put away. Done already |

`in` is `document` or `page`; a page is named by its permanent id. `from` is a day still to come: until then both sides are right, and nothing is to be changed. Markdream never changes a document: a finding about one is for you to act on. What was done to pages is told by the run that did it.

## As a library

```ts
import { AnthropicModel, Check, Dream, FolderMemory, FolderSource } from "markdream";

const model = new AnthropicModel();
const docs = new FolderSource("./docs");

const dream = new Dream({ model, memory: new FolderMemory("./docs/_agents") });
await dream.run(docs);
const report = await dream.lint();

const check = new Check({ model, state: new FolderMemory("./docs/.markdream") });
const { disagreements } = await check.run(docs);
```

Markdream meets the world through three small interfaces, so it can sit inside any editor or pipeline:

| Interface | Default here | Swap in |
|---|---|---|
| `Source` | `FolderSource` | a workspace's documents, a git tree, a Notion or Confluence export |
| `MemoryDir` | `FolderMemory`, `MapMemory` | a database or object storage |
| `Model` | `AnthropicModel` (Claude, structured outputs, a context that repeats cached), `ClaudeCodeModel` | any model that can answer to a JSON schema |

## Models

`ClaudeCodeModel` asks the Claude Code on this computer instead of the API. Each request is one `claude -p` with no tools, no MCP servers and none of your own instructions, in an empty folder, so it can only read the request and answer. `ClaudeCodeAgentModel` does the same for an agent: a conversation is one `claude -p` that has the agent's own tools and no others. Its limit then counts what the same requests would cost through the API.

`AnthropicModel` uses `claude-sonnet-5-6` for both tasks by default: filing at low effort, judging at high. Set `MARKDREAM_EXTRACT_MODEL` / `MARKDREAM_JUDGE_MODEL`, or pass `extractModel` / `judgeModel`, to pick others. An agent uses the same model at medium effort: `MARKDREAM_AGENT_MODEL` picks another, whose price must be known, because its spending is limited. With `MARKDREAM_AGENT_CHECK_MODEL` too, that Claude model judges what documents disagree on. The agent's model reads the documents and notes passages that may disagree, the judge is shown those passages with what is around them instead of whole documents, and then the pages are written: `MARKDREAM_AGENT_MODEL=claude-haiku-5-5 MARKDREAM_AGENT_CHECK_MODEL=claude-sonnet-5-6` has the cheap model read and write, and the better one judge. In code, it is the `checker` of an `AgentModel`. Requests a safety classifier declines fall back to another model on the server, except those to Haiku, which has none.

## Develop

```bash
npm ci
npm run typecheck
npm test          # node:test, with coverage
npm run build
```

No build step for tests: Node runs the TypeScript directly. They call no model, so they need no key.

To change something, see [CONTRIBUTING.md](CONTRIBUTING.md). Found a security problem? See [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE). It covers the code, not the Markbase name and logo: see Markbase's [trademark policy](https://github.com/Markbase-Team/Markbase/blob/main/TRADEMARK.md).
