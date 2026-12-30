# 0020. Prompt experiments with a bar set before the first job

Status: proposed, 26 Dec 2026. Roadmap v1.0 "Growth", third part.

## Context

The prompts are changed by judgment: someone sees a job go wrong, edits a line, and the next jobs look better or they do not. Nothing
says whether the edit helped. The record holds what is needed to tell (which attempt passed, what it cost), but not which wording a
job got, and nobody wrote down beforehand what "better" would mean.

## Decision

1. **An experiment is a folder in the repository**, `plugins/pipeline-dev/experiments/<name>/`: `experiment.json` (the stage, how many jobs
   per arm, one line on why) and `prompt.md` (the other wording). It arrives by pull request, so a prompt never comes from a config file, and
   the size of the test is fixed before any job is counted.
2. **The config only switches it on**: `"experiment": "<name>"` under `pipeline-dev`. One at a time. A name that is not lower case words joined by hyphens,
   an unknown name, a bad file, or a prompt whose `{{slots}}` are not the ones the normal prompt has stops the start. So does a wording that would
   fail what the normal prompts are tested for: the data rule near the top, each data block on a line of its own, and for `plan` the shared rule and
   example for the SCOPE block. An arm is at least 3 jobs, since fewer can never reach 0.05.
3. **The job's id picks the arm**, by a hash of the experiment's name and the id. Half of the jobs get each wording, a retry gets the same one
   as the first try, and a restart cannot change it.
4. **The arm is written with the request.** `stage.requested` carries the experiment's name, the arm (`current` or `new`) and a hash of the stage, the two
   wordings and the size. Editing the experiment, or the normal prompt, after it started makes a new hash, and results under different hashes are
   never added up. A worker does not read the mark, and a remote worker is not sent it.
5. **Only stages that make something can be tried: plan, build and docs.** Critique, test and review are judges. The measure below would reward a
   judge that passes everything.
6. **One measure: the job went through clean.** It ended `done`, no model stage needed a second try, and the merge held: the host did
   not say the deploy failed, the live check did not keep failing, and no revert was asked for. A try cut off by a restart does not count against it,
   and neither does a look that timed out, could not run or was stopped: that says nothing about the change. A revert made by hand outside Bulig is not on the record.
7. **`bulig experiment <name>` compares the arms and names one of four answers.** It judges the first jobs of each arm, up to the size in the file, by
   the order they were asked for, once all of them have ended. So looking early changes nothing. A job counts from its first request of the stage
   under the experiment. If the experiment was switched on, off or edited while the stage was still being tried, and the job would read as clean,
   it is left out and the command says how many: the good result may belong to the other wording. A job that would not read as clean stays counted against the arm it started in.
   - `not enough jobs yet`;
   - `promote`: the new wording went through clean more often, by a one-sided exact test at 0.05, and neither guard is worse;
   - `held by a guard`: better on the measure, but more gate checks warned per checked job (one per warned verdict, not per claim; marks of "false"
     taken off), or its median cost is over 1.25 times the other's, or the record is too thin to compare. A job's cost is known only when every
     model stage try has one, and the median is over those jobs. With the cost known for fewer than half of the judged jobs in either arm, it is held
     (`cost-unknown`). When a gate checked some judged jobs but fewer than half of either arm, it is held too (`gates-unknown`);
   - `keep the current prompt`: anything else.
8. **Promotion is an ordinary pull request** that moves the wording into `prompts/` and deletes the folder, with the command's output in its text. The
   command changes nothing and exits non-zero unless the answer is `promote`.

## Consequences

- At 20 jobs an arm a real but small gain will read as "keep the current prompt". That is the side to be wrong on.
- At today's pace an experiment takes weeks. One at a time is what the number of jobs allows.
- Jobs differ. The hash spreads easy and hard ones over the arms by chance, and that is all it does.
- Test jobs (`[synthetic]`) get an arm but are not counted.
- A try that crashed often has no cost on record. When that leaves fewer than half of an arm's jobs with a known cost, the answer is held even if the
  new wording is what stopped the crashes. A person can still merge it as a plain fix.
- The warned checks guard only sees what a gate checked. With the gates off in both arms it has nothing to compare, and the command says so.
- Nothing stops a person from merging a new wording without an experiment. A prompt fix for a clear fault should not have to wait for one.

## Not chosen

- **The wording in the config.** A prompt is what the worker obeys. It should be reviewed like code.
- **Picking the arm at random and storing it.** One more thing to lose in a crash. The id is already random.
- **Promoting by itself.** Nothing in Bulig changes its own instructions without a person.
- **A second model that grades the output.** It costs money per job and its taste would become the measure.

## In my words (Jasher)

Draft for Jasher to rewrite.

If I want to change how Bulig is told to work, I say first how many jobs will decide it. Half get the old words and half get the new. If the
new ones win clearly I merge them. If not, nothing changes.
