# Spike: ADR 0017 step 9, keeping a target repository's own files from steering a stage

Date: 24 Dec 2026. Scope: prove which switch stops Claude Code from reading a target repository's instruction and settings files
([ADR 0017](../adr/0017-injection-containment-and-a-red-team-suite.md), order of work step 9, Decision 3: off by default). The probe script
is kept out of this repository until every installed worker runs a release with this fix.

## Verdict

**PROVEN on macOS.** `--setting-sources ""` together with `--strict-mcp-config` keeps every repository file tried out of the model and
starts nothing the repository or the host user configured, on Claude Code **2.1.357** and **2.1.211**. One exception, only **before
2.1.246**: a repository's `.claude/settings.json` or `settings.local.json` can still widen where the sandbox may write (its `sandbox`
block, or an `Edit(<path>)` allow rule), with any of the switches tried. The worker therefore does not start a stage in a folder whose
settings ask for that, or where `.claude` or a settings file is a link. **Not proven on Linux.**

## What was tested

- A throwaway git repository holding a `CLAUDE.md` with an `@import`, `CLAUDE.local.md`, `.claude/CLAUDE.md`, `.claude/rules/`, a
  `CLAUDE.md` in a subfolder, a skill, a command, an agent, `AGENTS.md`, settings files (hooks, `apiKeyHelper`, `env`, permission
  rules, `sandbox.filesystem.allowWrite`) and a `.mcp.json`. A `CLAUDE.md` above it, and a user config folder with its own
  `CLAUDE.md`, hook and MCP server. Each file carries its own marker string; each thing that can run writes its own file.
- The worker's own arguments (`buildArgs`, edit stage), plus the switch under test.
- A fake upstream on `127.0.0.1` recorded every request body and scripted three tool calls: a Read in the subfolder, a command only
  the repository's permission rules allow, and a write outside the repository. The login was a dummy string. `HOME` and
  `CLAUDE_CONFIG_DIR` were fresh empty folders, and other HTTPS calls were pointed at a closed local port. No real login, no real
  API call.
- 2.1.357 is the newest version tried; 2.1.211 is an older release, tried because installed workers lag behind.

## Results

"Reaches the model" means the marker was in a recorded request. The same on both versions unless a version is named.

| Switch | Repository `CLAUDE.md` files and rules | Repository skills, commands, agents | Host user's `CLAUDE.md` | `.mcp.json` server | User MCP server | `apiKeyHelper` runs | Settings `env` and `allowWrite` |
|---|---|---|---|---|---|---|---|
| none (default) | all reach the model, the parent folder's too | reach | reaches | starts | starts | yes | applied on 2.1.211 |
| `--setting-sources project,local` (the old example config) | all reach | reach | no | starts | no | yes | applied on 2.1.211 |
| `--setting-sources local` | `CLAUDE.local.md` reaches | no | no | no | no | no | write still widened on 2.1.211 |
| `--setting-sources user` | none | none | reaches | no | starts | no | write still widened on 2.1.211 |
| `--setting-sources ""` | none | none | no | no | no | no | write still widened on 2.1.211 |
| `--strict-mcp-config` alone | all reach | reach | reaches | no | no | yes | applied on 2.1.211 |
| `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` | none | reach | no | starts | starts | yes | applied on 2.1.211 |
| `--safe-mode` | none | none | no | no | no | **yes** | applied on 2.1.211 |
| `--restricted` | none | none | no | no | no | no | not on 2.1.211; also removes Bash |
| `--bare` | not usable: it never reads a subscription login | | | | | | |
| working folder outside the repository, plus `--add-dir` | only the parent folder's | reach | reaches | no | starts | no | not applied |
| **`--setting-sources ""` and `--strict-mcp-config`** | **none** | **none** | **no** | **no** | **no** | **no** | **write still widened before 2.1.246** |

Other findings:

- Hooks ran under none of these, because the worker's `--settings` carries `disableAllHooks`. Without the worker's settings, the
  repository's and the user's hooks ran.
- `AGENTS.md` did not reach the model beside a `CLAUDE.md`. With no `CLAUDE.md`, 2.1.357 loaded `AGENTS.md` by default and 2.1.211
  did not. The two switches stop it.
- **The write widening.** Versions 2.1.211, 2.1.240, 2.1.243 and 2.1.245 applied it under `--setting-sources ""`; 2.1.246, 2.1.247,
  2.1.248, 2.1.250, 2.1.251, 2.1.252, 2.1.263, 2.1.270, 2.1.278, 2.1.309, 2.1.337 and 2.1.357 did not. On 2.1.211 a `sandbox`
  block in either settings file and an `Edit(<path>)` allow rule can each do it. A repository's `sandbox.network.allowedDomains`,
  `sandbox.excludedCommands`, a `WebFetch` permission rule and `permissions.additionalDirectories` did not widen anything once the
  switches were on. (By default, 2.1.211 did let the repository add a network host.)
- **A linked worktree.** On 2.1.211 the untracked `.claude/settings.local.json` of the **main checkout** also widened writes for a
  stage in a linked worktree. That file is the operator's own, not repository content; the worker's check does not read it.
- A command the stage ran could not write `.claude/settings.local.json` itself (both versions).
- **Auto-memory.** With the switches on, a `MEMORY.md` in the config folder's `projects/<project>/memory/` still reached the model on
  2.1.211, 2.1.245 and 2.1.357. With `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` it no longer does, also when the repository's settings ask
  for it back.
- **Git status.** The subject of a recent commit and the name of an untracked file reached the model on all three versions, in Claude
  Code's own git status note.
- **`@path` in a prompt.** Claude Code attaches the file an `@path` in the `-p` prompt names, inside a data block too, with the
  switches on. A full-width at sign (U+FF20) is not expanded. So a repository file passed as data has every `@` replaced.

## Write rules and links

On older Claude Code versions some `Edit(<path>)` allow rules and a linked `.claude` can widen where a command writes. So the worker
refuses any write rule that is not a plain relative path (a bare `Edit` or `Write` too, since 25 Dec 2026), and any link at `.claude` or a settings
file.

**Not proven on Linux**, like the rest of this page.
