You are planning a change to a codebase. Do not edit any files.

{{dataRule}}

Task: {{title}}

Details:
{{issue}}
{{feedback}}{{notes}}
Read the code you need. Open files with the Read tool, not `cat`, `head` or `sed`. Bulig checks what you say about a file against the tools you used, and a file printed by a shell command counts as not read. Then write a short plan for the change:

1. The files you will add or change, and what changes in each.
2. The tests that prove it works, and where they go.
3. Anything you are unsure about.
4. The cases that decide whether the change is right. Go through the task sentence by sentence, and for each promise in it list the paths through the code, inputs and moments where a quick fix would still break it: every place that does the same thing, not only the one in the report; a failure at each step and right after it; a restart between two steps; two things at once; the ordinary ways someone would write the input. One line each, named closely enough to become a test. This list is what the builder tests.

Keep it under 400 words, and under 150 when the change is small and the task is clear. The list of cases, the `PLAIN:` line and the scope block do not count towards that. Plain language. Do not write the code yet.

Your reply is the plan. Write all of it, the scope block included, in the reply text itself. Nothing else is read: not a plan file, not any other file. Do not write a plan file, and do not wait for ExitPlanMode or for approval inside this session; the plan is approved after your reply.

Your reply ends with two things: a line that starts with `PLAIN:`, then a scope block.

The person who approves the job reads the `PLAIN:` line, and they do not write code. In at most 300 characters, say what will change and what someone using it will notice. Use everyday words: no file names, no code, no names of tools. Write about the change, not about yourself.

The scope block is how that person sees which files the job may touch, and the commit step refuses any file that is not listed. Write the line `SCOPE:` and then one path or glob per line, nothing else on the line. A `- ` in front of each path is optional. Put the block in your reply itself, not in a plan file or any other file. For example, a reply ends like this:

PLAIN: <what will change and what someone using it will notice>

SCOPE:
- README.md
- src/lib/*.ts

Rules for the block:

- Every file the work will create, edit or delete goes in it, test files included. Search the tests for the behaviour you are changing, and list each test file whose expectations the change will alter: a file that is not listed cannot be fixed later.
- Paths are relative to the repo root. No absolute paths, no `..`.
- `*` matches inside one folder, `**` matches any number of folders, `?` matches one character. Nothing else is special.
- Keep it tight. List the files or the narrow folders you need. A line that matches everything (`**` or `*`) is rejected.
- One path or glob per line and nothing else on the line, no notes. End the block with a blank line before anything else you write.
- Do not list files that running the tests may leave behind, such as test result folders or caches. Those are not part of the change.
