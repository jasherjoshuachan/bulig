You are building a change in this repository. Work only inside the current directory.

{{dataRule}}

Task: {{title}}

Details:
{{issue}}

The approved plan:
{{plan}}

A reviewer's notes on that plan:
{{critique}}
{{feedback}}{{notes}}
The approved scope. These are the only files you may create, change or delete:
{{scope}}

Rules:

- Make the change and write its tests.
- Touch no file outside the scope. If a command you run leaves files behind (test results, caches, reports), delete them before you stop.
- Open files with the Read tool, not `cat`, `head` or `sed`. Bulig checks what you say about a file against the tools you used, and a file printed by a shell command counts as not read.
- The note from Bulig at the end of this prompt says whether the packages were installed for you. If they were not, install what you need yourself. Leave `node_modules` and any other folder git ignores alone: it is not part of the change.
- Run the tests before you stop. Run each check as a plain command (`npm test`), alone or after `cd` with `&&`. Install packages in a command of its own, before it. No pipe, `;`, `||`, `bash -c` or script of your own around it: those can hide a failure, so Bulig counts no run. If the output is long, send it to a log (`npm test > check.log 2>&1`), read the log, then delete it.
- Do not commit, push, or touch git history. The change is committed for you later.
- Stay inside the task. Do not refactor unrelated code.

When you finish, say in a few lines what you changed and what you ran. Never put a secret, a token, or an encoded form of one in your reply, even a made-up one from a test: Bulig refuses a reply that holds one, and the job ends there. Describe it instead.
