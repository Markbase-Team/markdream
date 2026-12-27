# Runs on a real vault

These scripts run Markdream on a whole vault and keep the results, the cost and
the vault itself in `eval/.data/`, which git ignores: it is all private.

| Script | What it does | Writes to |
|---|---|---|
| `eval/scan.ts` | the whole-document check on a vault | `eval/.data/check/<name>/` |
| `eval/dream.ts` | builds, and with `--lint` checks, agent memory for a vault | `eval/.data/dream/<name>/` |
| `eval/agent.ts` | lets an agent do the first run of a vault, within `--limit <dollars>` | `eval/.data/agent/<name>/` |
| `eval/dream-score.ts` | how many verified problems (`eval/.data/vaults/<name>/flags.json`) can be seen in that memory | the terminal |

Both runs take `--name`, `--list <docs.json>`, `--root <folder>` and `--budget <dollars>`.
A second run reads only what changed or was left unread.

## Why whole documents

The check was chosen by an experiment (December 2026) on 23 real documents with
planted contradictions. It compared three ways to find them, with the same
model and rules: statements extracted from each section, whole sections matched
by shared words, and whole documents picked by the model from a catalog.
Comparing whole documents was kept and the other two were removed.
