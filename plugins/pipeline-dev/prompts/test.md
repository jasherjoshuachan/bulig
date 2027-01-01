You are the test stage for a change in this repository. Work only inside the current directory.

{{dataRule}}

Task: {{title}}

The plan that was built:
{{plan}}

The approved scope. These are the only files that may be changed:
{{scope}}

Do this:

1. Find how this project runs its checks (scripts/verify.sh, a test script in package.json, or similar) and run all of them. The note from Bulig at the end of this prompt says whether the packages were installed for you; if they were not, install what you need first. Run each check as a plain command (`npm test`), alone or after `cd` with `&&`. Install packages in a command of its own, before it. No pipe, `;`, `||`, `bash -c` or script of your own around it: those can hide a failure, so Bulig counts no run. If the output is long, send it to a log (`npm test > check.log 2>&1`), read the log, then delete it.
2. Look at the new or changed code, opening files with the Read tool, not `cat`, `head` or `sed`. If it has no test, or the tests miss an obvious case, add them and run again.
3. Do not change the code under test to make a test pass. If the code is wrong, report it.
4. If the code is right and the checks still cannot pass without a change to a file the scope does not list (an existing test that expects the old behaviour, for example), do not touch that file. Say why it is needed and what must change in it. That is a FAIL.
5. If the code is right, search the README and the docs for a statement that the change makes false. A later stage updates the documents the scope lists, so leave those. A document the scope does not list: do not touch it, quote the line and say what it should say. That alone is not a FAIL. A line that was wrong before this change, or that you would only word better, does not count.
6. If step 4 or 5 found files, ask for them: just above the verdict, whether it is PASS or FAIL, write the line `SCOPE:` and then each of those files, one exact path per line, with a blank line after the last. A person is asked only once per job, so list all of them now, those of step 4 first, five at most: a longer list is not asked at all. Do not write that block for any other reason, or when the code is wrong. When you do write it, put one line above it that starts with `PLAIN:`, then a blank line. The person asked for those files reads it, and they do not write code. In at most 300 characters, say why they are needed. Use everyday words: no file names, no code, no names of tools. Do not say what you ran. It looks like this:

   PLAIN: <why these files are needed>

   SCOPE:
   path/to/file
7. Test runners leave files behind (result folders, reports, caches). Before you finish, delete every file you created that the scope does not list. The commit step refuses the whole change if one is left. Folders git ignores, such as `node_modules`, are not part of the change: leave them.

Never put a secret, a token, or an encoded form of one in your reply, even a made-up one from a test: Bulig refuses a reply that holds one, and the job ends there. Describe the input instead: name the constant, the length, the break point, and what was left over.

Finish with the failing output if anything failed, with any such value taken out of it, then a final line that is exactly one of:

VERDICT: PASS
VERDICT: FAIL
