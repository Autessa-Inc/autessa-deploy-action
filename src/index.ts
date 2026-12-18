import * as core from '@actions/core';
import * as github from '@actions/github';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { deploy, diff, loadStages, publish, renderDiffMarkdown, resolveTargets } from '@autessa/cdk';
import type { Exec } from './buildTool';
import { run, type PullRequestComments } from './main';

/** Runs a build tool, streaming its output to the log and keeping a copy for the summary. */
const exec: Exec = (command, args, { cwd, env }) =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, env: env as NodeJS.ProcessEnv, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString('utf8');
      output += text;
      process.stdout.write(text);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code: code ?? 1, output }));
  });

function prComments(token: string): PullRequestComments | undefined {
  const ctx = github.context;
  const issueNumber = ctx.payload.pull_request?.number;
  if (!token || !issueNumber) return undefined;
  const octokit = github.getOctokit(token);
  const { owner, repo } = ctx.repo;
  return {
    issueNumber,
    async list() {
      const all = await octokit.paginate(octokit.rest.issues.listComments, { owner, repo, issue_number: issueNumber, per_page: 100 });
      return all.map((c) => ({ id: c.id, body: c.body ?? null }));
    },
    async create(body) {
      await octokit.rest.issues.createComment({ owner, repo, issue_number: issueNumber, body });
    },
    async update(id, body) {
      await octokit.rest.issues.updateComment({ owner, repo, comment_id: id, body });
    },
  };
}

const input = (name: string): string => core.getInput(name);

const result = await run({
  // publish/index.js sets this before it loads the bundle; the root action leaves it unset.
  action: process.env['AUTESSA_ACTION'] === 'publish' ? 'publish' : 'deploy',
  input,
  sdk: { diff, deploy, publish, renderDiffMarkdown, loadStages, resolveTargets },
  exec,
  files: { exists: (p) => existsSync(p) },
  platform: process.platform,
  env: process.env,
  github: prComments(input('github-token')),
  log: {
    info: (m) => core.info(m),
    warning: (m) => core.warning(m),
    setSecret: (v) => core.setSecret(v),
    setOutput: (n, v) => core.setOutput(n, v),
    setFailed: (m) => core.setFailed(m),
    summary: async (md) => {
      await core.summary.addRaw(md, true).write();
    },
  },
});
// The same exit codes as the Autessa CLIs (3 widens access, 4 would purchase).
if (!result.ok) process.exitCode = result.exitCode;
