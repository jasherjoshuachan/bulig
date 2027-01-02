import { describe, expect, it } from 'vitest';
import { createMemoryPlugin, formsThatWorked, lessonsFor, noteForms, noteRuns, parseTrack, type MemoryRecord } from '../src/index.ts';
import { ended, fakeCtx } from './fake.ts';

const J = 'job-1';
const REPO = '/srv/work/shop';
const run = (target: string, ok: boolean) => ({ tool: 'Bash', kind: 'run', target, ok });
const edit = { tool: 'Edit', kind: 'edit', target: 'src/a.ts', ok: true };
const LOGGED = 'pnpm install --frozen-lockfile > $TMPDIR/install.log 2>&1';
const PLAIN = 'pnpm install --frozen-lockfile 2>&1';
/** What is learned when `failed` fails and `worked` works, with `between` in the middle. */
const learned = (failed: string, worked: string, ...between: unknown[]) => formsThatWorked([run(failed, false), ...between, run(worked, true)]);

describe('a command that failed in one form and worked in another', () => {
  it('the install that failed with its output in a file, and worked without', () => {
    expect(learned(LOGGED, PLAIN)).toEqual([PLAIN]);
    for (const failed of ['pnpm install --frozen-lockfile > "$TMPDIR/install.log" 2>&1', 'pnpm install --frozen-lockfile &>$TMPDIR/x', 'pnpm install --frozen-lockfile >> /tmp/claude-501/3f2a9c1b/log 2>&1', 'pnpm install 2> "a b.log" --frozen-lockfile']) {
      expect(learned(failed, PLAIN), failed).toEqual([PLAIN]);
    }
    expect(learned(PLAIN, 'pnpm install --frozen-lockfile > install.log')).toEqual(['pnpm install --frozen-lockfile > install.log']);
  });

  it('looking around between the two tries changes nothing, and steps that only look may follow the one that worked', () => {
    const looks = [run('cat $TMPDIR/install.log', false), run('echo "$TMPDIR"; ls -la | head -5', true), run('git status --short', true), run('env | grep TMP | cut -d= -f1', true), run('pnpm --version', true), { tool: 'Read', kind: 'read', target: 'package.json', ok: true }];
    expect(learned(LOGGED, `${PLAIN} && echo done`, ...looks)).toEqual([PLAIN]);
  });

  it('a later success of something else is not paired with the failure', () => {
    for (const worked of ['pnpm install', 'pnpm test 2>&1', 'pnpm install --frozen-lockfile --offline', 'CI=1 pnpm install --frozen-lockfile', 'npm install --frozen-lockfile', 'cd web && pnpm install --frozen-lockfile']) {
      expect(learned(LOGGED, worked), worked).toEqual([]);
    }
    // A narrower test run is another command, not another form.
    expect(learned('pnpm test > out.log', 'pnpm test one.test.ts')).toEqual([]);
  });

  it('only a change of where the output goes is another form', () => {
    expect(learned('pnpm install', 'pnpm install 2>&1')).toEqual([]);
    expect(learned('pnpm install', 'pnpm install')).toEqual([]);
  });

  it('anything in between that could be why it worked ends the pairing', () => {
    for (const between of [edit, run('mkdir -p tmp', true), run('git diff --output=.npmrc', true), run('env X=1 make a', true), run('echo x > .npmrc', true), run('cd web', true), run('echo `rm -rf x`', true), run('pnpm config set a b; echo ok', true), { tool: 'Task', kind: 'other', target: '', ok: true }, run('x'.repeat(300), true), null]) {
      expect(learned(LOGGED, PLAIN, between), JSON.stringify(between)).toEqual([]);
    }
  });

  it('a line whose end says nothing about the command is neither a failure nor a success', () => {
    for (const worked of ['pnpm install --frozen-lockfile 2>&1 | tail -5', 'pnpm install --frozen-lockfile; echo $?', 'pnpm install --frozen-lockfile || true', 'pnpm install --frozen-lockfile &', '(pnpm install --frozen-lockfile)']) {
      expect(learned(LOGGED, worked), worked).toEqual([]);
    }
    for (const failed of ['test -f x && pnpm install --frozen-lockfile > a.log', 'pnpm install --frozen-lockfile > a.log && grep ok a.log', 'pnpm install --frozen-lockfile > a.log | tail']) {
      expect(learned(failed, PLAIN), failed).toEqual([]);
    }
  });

  it('a form that failed and later worked was not why, and a command that only looks is never learned', () => {
    expect(formsThatWorked([run(LOGGED, false), run(PLAIN, true), run(LOGGED, true)])).toEqual([]);
    expect(learned('cat a > /nope/b', 'cat a')).toEqual([]);
  });

  it('reads Bash run records only', () => {
    expect(formsThatWorked([{ ...run(LOGGED, false), kind: 'other' }, run(PLAIN, true)])).toEqual([]);
    expect(formsThatWorked([run(LOGGED, false), { ...run(PLAIN, true), ok: 'yes' }])).toEqual([]);
    expect(formsThatWorked([run(LOGGED, false), { ...run(PLAIN, true), tool: 'Other' }])).toEqual([]);
  });

  it('a form that names this machine, a folder made for one job or a credential is not kept', () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(3)}`;
    for (const args of ['--dir /srv/jobs/a', '--dir=~/x', '--dir "/srv/a"', '--store work-3f2a9c1b', '--store 1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', '--store run/aB3xYz', '--store tmp.QwErTyUiOp', '--store p123456', `--token ${token}`, `--token ghp_${'correcthorse'.repeat(3)}`, `--with ${'word '.repeat(45)}`]) {
      expect(learned(`pnpm install ${args} > a.log`, `pnpm install ${args}`), args).toEqual([]);
    }
    expect(learned('pnpm build > a.log', 'pnpm build 2>/dev/null')).toEqual(['pnpm build 2>/dev/null']);
  });
});

describe('a password that is an ordinary word', () => {
  // Put together here, so a secret scanner does not take these made-up lines for a real credential in the repository.
  const CURL = ['cu', 'rl'].join('');
  const lines = ['PGPASSWORD=correct-horse psql -f seed.sql', 'DB_PASS=hunter2 make seed', 'make seed DB_PASS=hunter2', "make seed 'DB_PASS=hunter2'", 'make seed DB=hunter2', 'mysql -u root -pswordfish db', `${CURL} -u bob:swordfish example.com`, 'API_KEY=swordfish npm run seed', 'NPM_TOKEN=swordfish npm publish', 'docker login --password swordfish', 'npm run seed --password swordfish', 'npm run seed --db-pass=swordfish', 'npm config set x swordfish', 'pnpm exec tool -pswordfish', 'pnpm exec tool -u bob:swordfish', 'git push --force', 'rm -rf node_modules', 'psql swordfish', 'env pnpm install',
    'pnpm exec psql -W swordfish', 'pnpm exec docker login -p swordfish', 'pnpm exec redis-cli -a swordfish ping', `npm run seed -- '{"password":"swordfish"}'`, 'npm run seed -- password:swordfish', 'npm run call -- -H "X-Api-Key: swordfish"', 'npm run seed --pw=swordfish', 'npm run seed --pw swordfish', 'npm run seed --login=bob:swordfish', 'make seed PW:=swordfish', 'make seed PW+=swordfish', 'make seed DB?=swordfish', 'npm run call -- -H "Authorization: Bearer swordfish"', 'npm run call -- -H "Proxy-Authorization: swordfish"', 'npm run call -- -H "X-Access: Bearer swordfish"', 'npm run call -- --cookie id=swordfish', 'npm run call -- --bearer=swordfish', 'npm run call -- -H "Bearer: swordfish"', `npm run call -- -d '{"bearer":"swordfish"}'`, 'npm run call -- --jwt swordfish'];
  it('is in no form that is kept', () => {
    for (const line of lines) expect(learned(`${line} > a.log`, line), line).toEqual([]);
    for (const line of ['pnpm run test', 'npm ci', 'npx vitest run a.test.ts', 'vitest run --passWithNoTests', 'vitest run --pass-with-no-tests', 'pnpm test auth.test.ts', 'make build', 'pnpm verify', 'pnpm exec vitest run a.test.ts', 'go test ./... -parallel 4', 'pnpm test --filter=auth', 'pytest --ignore=tests/auth', 'pytest --keyword a', 'npm run test -- --author x', 'tsc -p tsconfig.json']) expect(learned(`${line} > a.log`, line), line).toEqual([line]);
  });

  it('is in no check command that is kept either, and the lesson says only that one failed and passed', () => {
    for (const line of ['API_TOKEN=abcd-efgh pnpm test', 'pnpm test --password swordfish', 'mysql -pswordfish < check.sql', `${CURL} -H "X-Api-Key: swordfish" localhost/check`, 'make test DB_PASS:=swordfish', `${CURL} -H "Authorization: Bearer swordfish" localhost/check`, `${CURL} -H "Authorization: swordfish" localhost/check`]) {
      const track = noteRuns({ runs: [] }, 'build', [run(line, false), run(line, true)]);
      expect(track.runs.map((r) => [r.command, r.passedIn]), line).toEqual([['', 'build']]);
      expect(JSON.stringify(lessonsFor([], track)), line).not.toMatch(/swordfish|abcd-efgh/);
    }
  });
});

describe('the note it makes', () => {
  const event = { stage: 'test', evidence: [run(LOGGED, false), run(PLAIN, true)] };
  const finish = async (k: Awaited<ReturnType<typeof fakeCtx>>, id: string, times = 1) => {
    k.seedJob(id, REPO);
    for (let i = 0; i < times; i++) await k.deliver('stage.completed', event, id, 'worker-claude-code');
    await k.deliver('job.status', ended('done'), id);
  };

  it('is one fact on the repo, however often the event, the job end or the same lesson comes, and after a restart', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    k.seedJob(J, REPO);
    await k.deliver('stage.completed', event, J, 'worker-claude-code');
    await k.deliver('stage.completed', event, J, 'worker-claude-code');
    // A new process, with the state the first one left.
    const again = await fakeCtx(createMemoryPlugin(), { state: k.state });
    again.seedJob(J, REPO);
    await again.deliver('job.status', ended('done'), J);
    await again.deliver('job.status', ended('done'), J);
    await finish(again, 'job-2', 2);
    expect(again.records().map(([key, v]) => [key.startsWith('mem:repo:shop:'), (v as MemoryRecord).type, (v as MemoryRecord).source, (v as MemoryRecord).text, (v as MemoryRecord).data])).toEqual([
      [true, 'fact', 'lesson', 'A command failed in the test stage, and this form of it then worked.', { command: PLAIN }],
    ]);
    expect(again.of('memory.added')).toHaveLength(1);
  });

  it('is not made from two stages, nor from a plugin that is no evidence source', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    k.seedJob(J, REPO);
    await k.deliver('stage.completed', event, J, 'some-plugin');
    await k.deliver('stage.completed', { stage: 'build', evidence: [run(LOGGED, false)] }, J, 'worker-claude-code');
    await k.deliver('stage.completed', { stage: 'test', evidence: [run(PLAIN, true)] }, J, 'worker-claude-code');
    await k.deliver('job.status', ended('done'), J);
    expect(k.records()).toEqual([]);
  });

  it('a track from before this change reads as before, and a malformed form is dropped', () => {
    expect(parseTrack({ runs: [] })).toEqual({ runs: [] });
    expect(parseTrack({ runs: [], forms: [{ command: PLAIN, stage: 'test' }, { command: '', stage: 'test' }, { command: PLAIN, stage: 'NO NO' }, null, { command: 'x'.repeat(201), stage: 'test' }] })).toEqual({ runs: [], forms: [{ command: PLAIN, stage: 'test' }] });
  });

  it('at most three for one job', () => {
    const track = { runs: [] };
    noteForms(track, 'test', ['a', 'b', 'c', 'd'].flatMap((x) => [run(`make ${x} > o.log`, false), run(`make ${x}`, true)]));
    expect(lessonsFor([], track).map((l) => l.data?.command)).toEqual(['make a', 'make b', 'make c']);
    // The same form in a later run of the stage takes no second place.
    const twice = { runs: [] };
    for (const x of ['a', 'a', 'a', 'b']) noteForms(twice, 'test', [run(`make ${x} > o.log`, false), run(`make ${x}`, true)]);
    expect(lessonsFor([], twice).map((l) => l.data?.command)).toEqual(['make a', 'make b']);
  });
});
