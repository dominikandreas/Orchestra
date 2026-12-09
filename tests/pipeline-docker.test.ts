import { afterAll, beforeAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createTempRoot, cleanupTempRoot } from './helpers/temp-dir.js';
import { createGitRepoFixture } from './helpers/git-fixture.js';
import { startOpenAISseMock } from './helpers/openai-sse-mock.js';

const dockerEnabled = (process.env.ORCHESTRA_DOCKER_TEST || process.env.RELAY_DOCKER_TEST) === '1';

let root = '';
let s: typeof import('../src/server/store.js');
let g: typeof import('../src/server/git.js');
let jobs: typeof import('../src/server/jobs.js');
let p: typeof import('../src/server/change-pipeline.js');
let planProjectChange: typeof import('../src/server/planned-change.js').planProjectChange;

beforeAll(async () => {
  if (!dockerEnabled) return;
  ({ root } = await createTempRoot('orchestra-pipeline-docker-'));
  s = await import('../src/server/store.js');
  g = await import('../src/server/git.js');
  jobs = await import('../src/server/jobs.js');
  p = await import('../src/server/change-pipeline.js');
  ({ planProjectChange } = await import('../src/server/planned-change.js'));
});

afterAll(async () => {
  if (root) {
    await cleanupTempRoot(root, s?.db);
  }
});

const cases = [
  {
    mode: 'fixed' as const,
    expectedStages: ['design', 'research', 'implement', 'review', 'test']
  },
  {
    mode: 'adaptive' as const,
    expectedStages: ['research', 'implement', 'review', 'test'],
    nextStages: {
      research: 'implement',
      implement: 'review',
      review: 'test',
      test: 'done'
    } as Record<string, string>
  }
];

for (const { mode, expectedStages, nextStages } of cases) {
  test.if(dockerEnabled)(
    `${mode} pipeline executes real Docker tasks and reaches ready without auto-merging`,
    { timeout: 180000 },
    async () => {
      const mockAi = await startOpenAISseMock(
        ({ body: input, sendToolCall, sendText }) => {
          const hasTool = input.messages.some((m: any) => m.role === 'tool');
          const last = input.messages.at(-1);
          if (mode === 'adaptive' && last.role === 'user' && JSON.stringify(last.content).includes('Orchestra: the')) {
            const text = JSON.stringify(last.content);
            const stage = ['research', 'implement', 'review', 'test'].find((st) => text.includes(`the ${st} stage`))!;
            const next = nextStages![stage]!;
            sendToolCall('next-stage', 'choose_next_stage', {
              stage: next,
              reason: `Fixture evidence supports ${next}`
            });
          } else if (!hasTool) {
            const review = input.tools?.some((t: any) => t.function.name === 'submit_review');
            sendToolCall(
              'fixture-tool',
              review ? 'submit_review' : 'workspace',
              review
                ? { body: 'Fixture design/review evidence.', verdict: 'approved' }
                : { command: "printf 'pipeline implementation\\n' > result.txt" }
            );
          } else {
            sendText('Fixture artifact: goals, researched files, acceptance criteria and task evidence recorded.');
          }
        },
        { id: 'pipeline-fixture' }
      );

      try {
        const project = s.put('projects', { name: `Pipeline Docker fixture (${mode})` });
        const user = s.put('users', { name: `Fixture (${mode})`, role: 'owner' });
        const connection = s.put('connections', {
          name: `Local fixture (${mode})`,
          provider: 'pipeline-fixture',
          ownerId: user.id,
          status: 'connected',
          secret: s.encrypt({ type: 'api_key', key: 'fixture-only' }),
          config: {
            name: 'Pipeline fixture',
            api: 'openai-completions',
            baseUrl: mockAi.baseUrl,
            models: [
              {
                id: 'fixture',
                name: 'Fixture',
                reasoning: false,
                input: ['text'],
                contextWindow: 64000,
                maxTokens: 2048,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
              }
            ]
          }
        });
        let { repo } = await createGitRepoFixture({
          dir: join(root, `source-${mode}`),
          projectId: project.id,
          name: `Pipeline repository (${mode})`,
          userName: 'Fixture',
          userEmail: 'fixture@localhost',
          files: { 'README.md': 'Pipeline fixture\n' },
          commitMessage: 'Initial',
          gitModule: g
        });
        repo = s.put('repos', {
          id: repo.id,
          autonomy: 'auto',
          requireReview: true,
          testCommand: 'test -f result.txt && cat result.txt',
          connectionId: connection.id,
          model: 'fixture'
        });

        const change = await planProjectChange(
          project.id,
          {
            repoId: repo.id,
            title: `Design before implementation (${mode})`,
            description: 'Create result.txt after research.',
            connectionId: connection.id,
            model: 'fixture',
            mode
          },
          user
        );
        assert.equal(change.sourceSha, change.targetSha);

        const stages: string[] = [];
        for (let attempt = 0; attempt < 12; attempt++) {
          p.advanceChangePipelines();
          const pipeline = p.getChangePipeline(change.id)!;
          if (pipeline.status === 'ready') break;
          assert.equal(pipeline.status, 'running', pipeline.reason);
          const job = s.get('jobs', pipeline.currentJobId)!;
          assert.ok(job);
          stages.push(pipeline.stage);
          assert.equal(job.status, 'queued');
          await jobs.runJob(job);
          const finished = s.get('jobs', job.id)!;
          assert.equal(finished.status, 'completed', finished.error);
          if (['design', 'research'].includes(pipeline.stage)) {
            assert.equal(await g.revision(repo, change.source), change.sourceSha);
            assert.equal(await g.git(finished.path, 'status', '--porcelain'), '');
          }
        }

        assert.deepEqual(stages, expectedStages);
        assert.equal(p.getChangePipeline(change.id)!.status, 'ready');
        assert.equal(s.get('changes', change.id)!.status, 'open');
        assert.equal(await g.git(repo.path, 'show', `${change.source}:result.txt`), 'pipeline implementation');
        await assert.rejects(() => g.git(repo.path, 'show', 'main:result.txt'));
        assert.equal(p.getChangePipeline(change.id)!.evidence.length, expectedStages.length);
      } finally {
        await mockAi.close();
      }
    }
  );
}
