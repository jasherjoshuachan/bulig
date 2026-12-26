# self-diagnosis

Finds what keeps failing in Bulig's own record and drafts one fix at a time (ADR 0019). Off until the config enables it; only `serve` loads it.

```json
"enabled": ["...", "self-diagnosis"],
"pluginConfig": { "self-diagnosis": { "repo": "~/Projects/bulig", "minJobs": 3, "windowDays": 14, "quietDays": 30 } }
```

| Setting | Default | What it does |
|---|---|---|
| `repo` | required | Bulig's own source on the kernel's machine. The only repository it makes jobs for. A remote worker needs a clone of it, as for any repo. |
| `minJobs` | `3` | Failed jobs with the same ending before it acts (2 to 100). |
| `windowDays` | `14` | How far back failed jobs count. |
| `quietDays` | `30` | How long it leaves an ending alone after making a job for it, whatever became of that job. |

It needs no grant.

Once a day it reads each recent failed job and names its ending as `<stage>:<kind>`, for example `test:rejected`. The kinds are a closed list: `rejected`, `out-of-scope`, `no-scope`, `conflict`, `checks`, `timeout`, `missing-tool`, `error`. A person's no, a usage limit, a model API that is down, an expired Claude login and a secret stopped by a screen are not faults and are not counted. Neither are test jobs (`[synthetic]`), drafts, or a stage cut off by a restart.

If one ending reaches `minJobs`, it makes a job with a `[draft]` title. It makes none while an earlier one of its own is still open. Say no on the plan card and it does not ask about that ending again for `quietDays`.

The job's text holds the ending, two counts and short job ids. No title, repository, error text or model text from the failed jobs is in it, because it ends up in a pull request that may be public. The planning model therefore works from the code and the kind of failure, not from logs. When that is not enough, deny the plan and start a job of your own with what you know.
