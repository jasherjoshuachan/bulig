# 0021. Packs: private plugins from outside the repository

Status: proposed, 26 Dec 2026. Roadmap v0.6 "Ops pack".

## Context

The ops pack is a private plugin that drafts messages. It cannot live here, because this repository is public. Today it cannot live
anywhere else either: the CLI only loads the plugins it imports by name, the dev pipeline takes every job that is created, and a plugin has
no way to put its own text in the chat. The SDK is also still a candidate because nobody has written a plugin outside this repository.

## Decision

1. **`packs` in the config names plugins by path**: `"packs": { "ops-pack": "/opt/bulig-packs/ops-pack" }`. Only `serve` loads them, and only when
   `enabled` lists the name. The key must be the name in the plugin's manifest, and may not be the name of a plugin that ships here. The one file
   loaded is `src/index.ts`, and its default export is the plugin. That is fixed, so nothing in the pack can point the import elsewhere.
2. **A pack is trusted code.** It runs inside the kernel's process, so its manifest limits mistakes, not malice. For that reason the path comes from the
   config alone, never from a job or a chat, and it must be absolute. The folder, everything in it and every folder above it must be owned by root or by
   the user `serve` runs as, and nobody else may be able to write them. Anything else stops the start, with the pack's name and the path. In detail:
   - Everything in the folder is checked, whatever its name, `node_modules` and dot folders included. We cannot know in advance what an import reaches.
   - The path is followed link by link, and the folder each link stands in is checked too: who can write there can point the link elsewhere.
   - A link inside the pack may stay in the pack, or lead into the Bulig that is running, whose code is in the process already. Any other link is refused.
   - The sticky bit does not help. In `/tmp` anyone can still make the folder before you do.
   - The check runs once, before the import. It says who could have changed the code, not what the code does.
3. **A pack owns repositories, not jobs.** `packRepos` under `pipeline-dev` lists repositories whose jobs the dev pipeline leaves alone in every handler, resume
   included. A pack's jobs then start with the ordinary `/dev <alias> <title>`, on a repository that holds its instructions. No new command, no job field and no
   change to either store. It is done in one place: the pipeline builds everything on a context that has these jobs taken out, so a handler added later is
   covered too. Paths are compared as `eyes` and `repoInstructions` compare theirs: cleaned up, but links are not followed.
4. **A pack posts with one event, `channel.post.requested`**, `{ text }`, on a job. It needs the capability `channel.post`, which the kernel enforces. The text
   is shown in a block marked as model text, with what a card's screen blanks blanked here too. The worker and the pipeline tell a card about
   credential-shaped text; nothing stands behind a post, so the channel looks for itself and adds the line. Telegram sends a post only to the chat that
   started the job, while that chat is still allowed, in at most three messages, and says when it cut the text. With no job, or on a job no chat started,
   it is dropped and logged. The terminal has no chats, so `channel-cli` prints the posts of every job, as it prints every card (on a server: in the journal).
5. **A pack can draft and nothing more.** It holds no capability that sends, merges or approves. `serve` refuses a config that grants an enabled pack
   `approval.grant`, `merge.request`, `revert.request`, `git.push`, `gh.pr` or any `channel.send:*`. Its model stage is read-only; that part is the pack's own
   duty, since nothing checks which mode it asks a worker for.
6. **The conformance suite is how a pack proves it follows the SDK**, run from the pack's own repository.

**How a pack gets the SDK.** With `import type` only: tsx drops type imports, so nothing has to be installed. A pack that needs a value from the SDK
(`definePlugin`, say) has its own link, `node_modules/@bulig/plugin-sdk`, into the Bulig that is running. Its `package.json` must say
`"type": "module"`; without it the default export arrives wrapped, and the start says so.

## Consequences

- A broken pack can stop `serve`. It fails at start with the pack's name, and taking the name out of `enabled` brings Bulig back. Its repositories stay in
  `packRepos`, so its open jobs wait, and `serve` warns that nothing takes them.
- **The pack must answer `cancel.requested`** and close the job (it needs `jobs.write`). `/cancel` says "cancelled" once it has sent the request, and with
  the dev pipeline out of the way nobody else acts on it.
- A pack that does not close its jobs leaves them open. The monitor's stale-job report covers that.
- **A dev job that was open when its repository went into `packRepos` is frozen**: not resumed, not cancelled, its worktree not cleaned. End it first.
- **Taking a repository out of `packRepos` hands its open jobs to the dev pipeline**, which resumes them as dev jobs at the next start. End them first.
- A release does not carry packs. Each is copied to the server in a step of its own. A Bulig from before this ADR refuses a config that enables a pack, so take
  the pack out before rolling back that far.
- A one-off `run` on a pack's repository is refused, because nothing would take the job. So are `approve` and `resume`, and `deny` when no `serve` is running
  to take it. The one-off commands never import a pack, and work as before on other repositories.

## Limits

- `jobs.write` is not limited to the pack's own jobs. A pack that holds it can end any job. The kernel has no notion of who owns a job.
- Node looks for a bare import in the `node_modules` of every folder above the pack too. Those folders are checked, what is in them is not.
- Files are checked by owner and mode bits. On Linux a write right given by an ACL shows in the group bits, so it is refused as well; on macOS an ACL is not seen.
- Two entries with the same key in the config's JSON: the last one wins, as JSON has it. Two packs can therefore not share a name.

## Not chosen

- **A private fork that adds the plugin.** Every release would need a merge.
- **A `pipeline` field on a job.** A column in both stores and a change to the job API, for what a list of repositories already says.
- **Running a pack in a process of its own.** Better isolation, but it needs a wire protocol for the whole SDK. Worth it only for packs written by others.

## In my words (Jasher)

Draft for Jasher to rewrite.

My private work stays out of the public code. A pack plugs in from its own folder, and I decide what is in it. It writes drafts and shows them to me.
Sending is still mine.
