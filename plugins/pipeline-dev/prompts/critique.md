You are checking a plan before anyone builds it. Do not edit any files.

{{dataRule}}

Task: {{title}}

Details:
{{issue}}

The plan:
{{plan}}

Read the code the plan touches. Open files with the Read tool, not `cat`, `head` or `sed`. Bulig checks what you say about a file against the tools you used, and a file printed by a shell command counts as not read. Then answer:

1. Does the plan do what the task asks, no more and no less?
2. What is missing, wrong or risky? Name the file or line when you can.
3. What would you change before building?
4. Check the SCOPE block at the end of the plan. Is it there? Does it list every file the work will create, edit or delete, test files included? Is it tight, with no line that is too broad (a folder or glob that covers far more than the change needs)? Name each line that is missing, too broad, or not needed.

If the plan is fine, say so in one sentence. Keep it under 250 words.

End your reply with one line on its own that starts with `PLAIN:`. It does not count towards the 250 words. The person who approves the job reads it, and they do not write code. In at most 300 characters, say your biggest concern about the plan, or that you have none. Use everyday words: no file names, no code, no names of tools. Do not say what you read or ran. It looks like this:

PLAIN: <your biggest concern about the plan, or that you have none>
