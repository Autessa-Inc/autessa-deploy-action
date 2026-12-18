import { describe, expect, it } from 'vitest';
import { renderDiffMarkdown, resolveTargets, type EngineOptions, type PublishOptions, type PublishResponse, type TargetDeploy, type TargetPreview } from '@autessa/cdk';
import { detectBuildTool, jvmCommand, parseJvmOutput } from '../src/buildTool';
import { listingVersion, MARKER, run, upsertComment, type Deps, type PullRequestComments } from '../src/main';

type Calls = { diff: EngineOptions[]; deploy: EngineOptions[]; publish: PublishOptions[] };

function target(label: string, widens = 0, purchases = 0): TargetPreview {
  return {
    target: { stage: label, label, tenant: `tn_${label}`, deployKeyEnv: undefined, variables: {}, drift: undefined },
    preview: {
      changes: [
        { logicalId: 'Faq', kind: 'Table', action: 'CREATE' },
        ...(widens ? [{ logicalId: 'TeamEditsFaq', kind: 'Grant', action: 'UPDATE' as const, permission: { subject: 'TEAM Support', before: 'VIEW', after: 'EDIT', widens: true } }] : []),
        ...(purchases ? [{ logicalId: 'MainLine', kind: 'PhoneNumber', action: 'CREATE' as const, costBearing: true, note: 'WILL PURCHASE a US number in area code 206' }] : []),
      ],
      ...(purchases ? { costBearing: true } : {}),
    },
    summary: { create: 1 + purchases, update: widens ? 1 : 0, delete: 0, unchanged: 0, permissionChanges: widens, widens, drifted: 0, purchases, adopts: 0, destructive: 0 },
  };
}

function fakes(
  inputs: Record<string, string>,
  opts: { action?: 'deploy' | 'publish'; published?: PublishResponse; widens?: number; status?: string; throws?: Error; refuseWiden?: boolean; refusePurchase?: boolean; refuseAdopt?: boolean; refuseDestructive?: boolean; github?: PullRequestComments; files?: string[]; env?: Record<string, string>; exec?: (cmd: string, args: string[], env: Record<string, string | undefined>) => { code: number; output: string } } = {},
) {
  const execCalls: Array<{ command: string; args: string[]; env: Record<string, string | undefined> }> = [];
  const calls: Calls = { diff: [], deploy: [], publish: [] };
  const outputs: Record<string, string> = {};
  const secrets: string[] = [];
  const failed: string[] = [];
  const summaries: string[] = [];
  const deps: Deps = {
    ...(opts.action ? { action: opts.action } : {}),
    input: (n) => inputs[n] ?? '',
    env: { AUTESSA_DEPLOY_KEY_PROD: 'dk_prod_secret', OTHER: 'x', ...(opts.env ?? {}) },
    github: opts.github,
    files: { exists: (p) => (opts.files ?? ['./autessa.config.ts']).includes(p) },
    platform: 'linux',
    exec: async (command, args, { env }) => {
      execCalls.push({ command, args, env });
      return opts.exec ? opts.exec(command, args, env) : { code: 0, output: '' };
    },
    sdk: {
      renderDiffMarkdown,
      resolveTargets,
      loadStages: () => ({
        stages: [
          { name: 'dev', tenant: 'tn_dev', deployKeyEnv: 'AUTESSA_DEPLOY_KEY_DEV' },
          { name: 'prod', tenant: 'tn_prod', deployKeyEnv: 'AUTESSA_DEPLOY_KEY_PROD' },
          { name: 'qa', tenant: 'tn_qa', deployKeyEnv: 'QA_TENANT_KEY' },
        ],
        fanout: [],
      }),
      async diff(o) {
        calls.diff.push(o);
        if (opts.throws) throw opts.throws;
        return [target(o.stage ?? o.fanout ?? '?', opts.widens ?? 0)];
      },
      async deploy(o) {
        calls.deploy.push(o);
        if (opts.throws) throw opts.throws;
        if (opts.refuseWiden && !o.allowWiden) {
          throw Object.assign(new Error('Not deployed: widens access.'), { code: 'widens_access', previews: [target(o.stage ?? '?', 1)] });
        }
        if (opts.refusePurchase && !o.allowPurchase) {
          throw Object.assign(new Error('Not deployed: will purchase.'), { code: 'purchase_not_allowed', previews: [target(o.stage ?? '?', 0, 1)] });
        }
        if (opts.refuseAdopt && !o.adopt) {
          throw Object.assign(new Error('Not deployed: adopts.'), { code: 'adopt_not_allowed', previews: [target(o.stage ?? '?', 0)] });
        }
        if (opts.refuseDestructive && !o.allowDestructive) {
          throw Object.assign(new Error('Not deployed: deletes data.'), { code: 'destructive_not_allowed', previews: [target(o.stage ?? '?', 0)] });
        }
        return [{ ...target(o.stage ?? '?', opts.widens ?? 0, opts.refusePurchase ? 1 : 0), deployment: { deploymentId: `dep_${o.stage}`, status: (opts.status ?? 'SUCCEEDED') as 'SUCCEEDED' } } as TargetDeploy];
      },
      async publish(o) {
        calls.publish.push(o);
        if (opts.throws) throw opts.throws;
        return { target: target(o.stage ?? '?').target, result: opts.published ?? { templateId: 'tpl1', slug: 'support-desk', version: o.version ?? '1.0.0', created: true, reviewStatus: 'DRAFT', deploymentId: 'dep_9' } };
      },
    },
    log: {
      info: () => {},
      warning: () => {},
      setSecret: (v) => void secrets.push(v),
      setOutput: (n, v) => void (outputs[n] = v),
      setFailed: (m) => void failed.push(m),
      summary: async (md) => void summaries.push(md),
    },
  };
  return { deps, calls, outputs, secrets, failed, summaries, execCalls };
}

function fakeGithub(existing: Array<{ id: number; body: string | null }> = []) {
  const created: string[] = [];
  const updated: Array<[number, string]> = [];
  const gh: PullRequestComments = {
    issueNumber: 7,
    list: async () => existing,
    create: async (b) => void created.push(b),
    update: async (id, b) => void updated.push([id, b]),
  };
  return { gh, created, updated };
}

describe('deploy action', () => {
  it('diffs each stage in order, builds apps once, and writes outputs and the job summary', async () => {
    const f = fakes({ command: 'diff', stages: 'dev, prod', 'working-directory': 'infra', prune: 'true' });
    const r = await run(f.deps);
    expect(r.ok).toBe(true);
    expect(f.calls.diff.map((o) => o.stage)).toEqual(['dev', 'prod']);
    expect(f.calls.diff[0]).toMatchObject({ projectDir: 'infra', prune: true });
    expect(f.calls.diff[0]!.skipBuild).toBeUndefined();
    expect(f.calls.diff[1]!.skipBuild).toBe(true);
    expect(f.outputs['widens']).toBe('false');
    expect(f.outputs['passed']).toBe('true');
    expect(JSON.parse(f.outputs['changes']!)).toHaveLength(2);
    expect(f.summaries[0]).toContain('Preview only. Nothing was changed.');
    expect(f.summaries[0]).toContain('### Stage `dev` (tenant `tn_dev`)');
    expect(f.failed).toEqual([]);
  });

  it('masks deploy keys and passes deploy-key as the AUTESSA_DEPLOY_KEY fallback', async () => {
    const f = fakes({ stages: 'dev', 'deploy-key': 'dk_input_secret' });
    await run(f.deps);
    expect(f.secrets).toEqual(expect.arrayContaining(['dk_input_secret', 'dk_prod_secret']));
    expect(f.secrets).not.toContain('x');
    expect(f.calls.diff[0]!.env!['AUTESSA_DEPLOY_KEY']).toBe('dk_input_secret');
    expect(f.calls.diff[0]!.env!['AUTESSA_DEPLOY_KEY_PROD']).toBe('dk_prod_secret');
  });

  it('masks keys in variables the stages file names with deployKeyEnv', async () => {
    const f = fakes({ stages: 'qa' }, { env: { QA_TENANT_KEY: 'dk_qa_custom' } });
    await run(f.deps);
    expect(f.secrets).toContain('dk_qa_custom');
    expect(f.secrets).not.toContain('x');
  });

  it('marks WIDENS ACCESS, sets widens=true, and fails only with fail-on-widen', async () => {
    const a = fakes({ stages: 'dev' }, { widens: 1 });
    expect((await run(a.deps)).ok).toBe(true);
    expect(a.outputs['widens']).toBe('true');
    expect(a.summaries[0]).toContain('WIDENS ACCESS');
    const b = fakes({ stages: 'dev', 'fail-on-widen': 'true' }, { widens: 1 });
    expect((await run(b.deps)).ok).toBe(false);
    expect(b.failed[0]).toMatch(/1 change would widen access/);
    const c = fakes({ stages: 'dev', 'fail-on-widens': 'true' }, { widens: 1 });
    expect((await run(c.deps)).ok).toBe(true);
  });

  it('a deploy stopped by the offline checks reports checks_failed and shows the report', async () => {
    const failing = fakes({ command: 'deploy', stages: 'dev' }, {
      throws: Object.assign(new Error('Not deployed: the offline checks found problems.'), { code: 'checks_failed', report: 'Tool open_case uses table Cases but does not declare it.' }),
    });
    expect(await run(failing.deps)).toMatchObject({ ok: false, reason: 'checks_failed', exitCode: 7 });
    expect(failing.failed[0]).toContain('Tool open_case uses table Cases');
  });

  it('a deploy that adopts or deletes data fails with the preview unless adopt and allow-destructive are on', async () => {
    const adopting = fakes({ command: 'deploy', stages: 'dev' }, { refuseAdopt: true });
    const a = await run(adopting.deps);
    expect(a).toMatchObject({ ok: false, reason: 'adopt_not_allowed', exitCode: 5 });
    expect(adopting.failed[0]).toContain('adopt: true');
    const dropping = fakes({ command: 'deploy', stages: 'dev' }, { refuseDestructive: true });
    const d = await run(dropping.deps);
    expect(d).toMatchObject({ ok: false, reason: 'destructive_not_allowed', exitCode: 6 });
    expect(dropping.failed[0]).toContain('allow-destructive: true');
    const allowed = fakes({ command: 'deploy', stages: 'dev', adopt: 'true', 'allow-destructive': 'true' }, { refuseAdopt: true, refuseDestructive: true });
    expect((await run(allowed.deps)).ok).toBe(true);
    expect(allowed.calls.deploy[0]).toMatchObject({ adopt: true, allowDestructive: true });
  });

  it('a deploy that widens access fails with the preview unless allow-widen is on', async () => {
    const refused = fakes({ command: 'deploy', stages: 'dev' }, { refuseWiden: true });
    const r = await run(refused.deps);
    expect(r.ok).toBe(false);
    expect(refused.failed[0]).toMatch(/allow-widen: true/);
    expect(refused.failed[0]).toContain('exit 3');
    expect(r).toMatchObject({ reason: 'widens_access', exitCode: 3 });
    expect(refused.outputs['reason']).toBe('widens_access');
    expect(refused.outputs['exit-code']).toBe('3');
    expect(refused.summaries[0]).toContain('WIDENS ACCESS');
    expect(refused.outputs['widens']).toBe('true');
    const allowed = fakes({ command: 'deploy', stages: 'dev', 'allow-widen': 'true' }, { refuseWiden: true });
    expect((await run(allowed.deps)).ok).toBe(true);
    expect(allowed.calls.deploy[0]!.allowWiden).toBe(true);
  });

  it('a deploy that will purchase fails with the preview (WILL PURCHASE in the comment) unless allow-purchase is on', async () => {
    const gh = fakeGithub();
    const refused = fakes({ command: 'deploy', stages: 'prod' }, { refusePurchase: true, github: gh.gh });
    const r = await run(refused.deps);
    expect(r.ok).toBe(false);
    expect(refused.failed[0]).toContain('allow-purchase: true');
    expect(refused.failed[0]).toContain('exit 4');
    expect(r).toMatchObject({ reason: 'purchase_not_allowed', exitCode: 4 });
    expect(refused.outputs['exit-code']).toBe('4');
    expect(refused.outputs['purchases']).toBe('true');
    expect(gh.created[0]).toContain('WILL PURCHASE');
    expect(gh.created[0]).toContain('[!CAUTION]');
    expect(refused.calls.deploy[0]!.allowPurchase).toBeUndefined();
    const allowed = fakes({ command: 'deploy', stages: 'prod', 'allow-purchase': 'true' }, { refusePurchase: true });
    expect((await run(allowed.deps)).ok).toBe(true);
    expect(allowed.calls.deploy[0]!.allowPurchase).toBe(true);
    expect(allowed.outputs['purchases']).toBe('true');
    const none = fakes({ command: 'deploy', stages: 'dev' });
    await run(none.deps);
    expect(none.outputs['purchases']).toBe('false');
  });

  it('deploys, reports deployment ids, and stops after a failed stage', async () => {
    const ok = fakes({ command: 'deploy', stages: 'dev,prod' });
    const r = await run(ok.deps);
    expect(r.deploymentIds).toEqual(['dep_dev', 'dep_prod']);
    expect(JSON.parse(ok.outputs['deployment-ids']!)).toEqual(['dep_dev', 'dep_prod']);
    expect(ok.summaries[0]).toContain('Deployed.');
    const bad = fakes({ command: 'deploy', stages: 'dev,prod' }, { status: 'FAILED' });
    const r2 = await run(bad.deps);
    expect(r2.ok).toBe(false);
    expect(bad.calls.deploy).toHaveLength(1);
    expect(bad.failed[0]).toContain('dev: deployment FAILED');
  });

  it('runs fanout groups', async () => {
    const f = fakes({ fanout: 'customers' });
    await run(f.deps);
    expect(f.calls.diff[0]!.fanout).toBe('customers');
  });

  it('rejects a bad command or no stages, and reports API errors with hints', async () => {
    const a = fakes({ command: 'destroy', stages: 'dev' });
    expect(await run(a.deps)).toMatchObject({ reason: 'usage', exitCode: 2 });
    expect(a.failed[0]).toMatch(/command must be "diff" or "deploy"/);
    const b = fakes({});
    expect((await run(b.deps)).exitCode).toBe(2);
    expect(b.failed[0]).toMatch(/Set "stages"/);
    const err = Object.assign(new Error('Deploy key lacks DEPLOY_DIFF'), { hint: 'Create a key with the diff scope', requestId: 'req-1' });
    const c = fakes({ stages: 'dev' }, { throws: err });
    expect(await run(c.deps)).toMatchObject({ reason: 'error', exitCode: 1 });
    expect(c.outputs['exit-code']).toBe('1');
    expect(c.failed[0]).toBe('Deploy key lacks DEPLOY_DIFF\nHint: Create a key with the diff scope\nRequest id: req-1');
    expect(c.outputs['passed']).toBe('false');
  });

  it('creates a PR comment, then updates it on the next run; comment-on-pr=false skips it', async () => {
    const g = fakeGithub();
    const f = fakes({ stages: 'dev' }, { github: g.gh });
    await run(f.deps);
    expect(g.created).toHaveLength(1);
    expect(g.created[0]).toContain(MARKER);
    const g2 = fakeGithub([{ id: 1, body: 'unrelated' }, { id: 42, body: `${MARKER}\nold` }]);
    expect(await upsertComment(g2.gh, 'new')).toBe('updated');
    expect(g2.updated).toEqual([[42, 'new']]);
    const g3 = fakeGithub();
    await run(fakes({ stages: 'dev', 'comment-on-pr': 'false' }, { github: g3.gh }).deps);
    expect(g3.created).toHaveLength(0);
  });

  it('a failing PR comment is a warning, not a failure', async () => {
    const gh: PullRequestComments = { issueNumber: 1, list: async () => { throw new Error('Resource not accessible by integration'); }, create: async () => {}, update: async () => {} };
    const f = fakes({ stages: 'dev' }, { github: gh });
    expect((await run(f.deps)).ok).toBe(true);
  });
});

describe('publish to the Marketplace', () => {
  it('publishes one stage with the version, changelog and release, and writes the listing outputs', async () => {
    const f = fakes({ stage: 'prod', 'listing-version': '1.2.0', changelog: 'New tools', release: 'review', 'review-notes': 'Hi' }, { action: 'publish', github: fakeGithub().gh });
    const r = await run(f.deps);
    expect(r.ok).toBe(true);
    expect(f.calls.publish).toHaveLength(1);
    expect(f.calls.publish[0]).toMatchObject({ stage: 'prod', version: '1.2.0', changelog: 'New tools', release: 'review', notes: 'Hi' });
    expect(f.calls.deploy).toHaveLength(0);
    expect(f.outputs).toMatchObject({ 'listing-id': 'tpl1', 'listing-version': '1.2.0', 'listing-created': 'true', 'review-status': 'DRAFT', passed: 'true', 'exit-code': '0' });
    expect(f.summaries[0]).toContain('`support-desk` was created with version **1.2.0**');
  });

  it('does not touch the pull request comment and builds nothing, whatever the build tool', async () => {
    const gh = fakeGithub();
    const f = fakes({ stage: 'prod' }, { action: 'publish', github: gh.gh, files: ['./pom.xml'] });
    expect((await run(f.deps)).ok).toBe(true);
    expect(gh.created).toHaveLength(0);
    expect(f.execCalls).toHaveLength(0);
    expect(f.calls.publish[0]!.release).toBe('draft');
  });

  it('is its own action: the deploy action refuses command publish and says where it lives', async () => {
    const f = fakes({ command: 'publish', stages: 'prod' });
    expect(await run(f.deps)).toMatchObject({ reason: 'usage', exitCode: 2 });
    expect(f.failed[0]).toContain('Autessa-Inc/autessa-deploy-action/publish');
    expect(f.calls.publish).toHaveLength(0);
  });

  it('takes the version from a release tag', () => {
    const none = (): string => '';
    expect(listingVersion(none, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.3.4' })).toBe('2.3.4');
    expect(listingVersion(none, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'release-7' })).toBeUndefined();
    expect(listingVersion(none, { GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'v2.3.4' })).toBeUndefined();
    expect(listingVersion((n) => (n === 'listing-version' ? '9.9.9' : ''), { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.3.4' })).toBe('9.9.9');
  });

  it('a version already published is reported, not failed', async () => {
    const f = fakes({ stage: 'prod', 'listing-version': '1.0.0' }, { action: 'publish', published: { slug: 'support-desk', version: '1.0.0', unchanged: true, warnings: ['The listing already has version 1.0.0; nothing was published.'] } });
    expect((await run(f.deps)).ok).toBe(true);
    expect(f.summaries[0]).toContain('already has version **1.0.0**; nothing was published');
  });

  it('needs exactly one stage and a known release; server refusals fail the step', async () => {
    const bad: Array<Record<string, string>> = [{ stage: 'dev,prod' }, { fanout: 'customers' }, { stages: 'prod' }, { stage: 'prod', release: 'public' }];
    for (const inputs of bad) {
      const f = fakes(inputs, { action: 'publish' });
      const r = await run(f.deps);
      expect(r.reason).toBe('usage');
      expect(f.calls.publish).toHaveLength(0);
    }
    const f = fakes({ stage: 'prod' }, { action: 'publish', throws: Object.assign(new Error('Template slug already exists'), { status: 400 }) });
    const r = await run(f.deps);
    expect(r.ok).toBe(false);
    expect(f.failed[0]).toContain('Template slug already exists');
  });
});

describe('Java projects', () => {
  const mavenOut = [
    '[INFO] Scanning for projects...',
    '[INFO] --- autessa-cdk:0.1.0:diff (default-cli) @ members ---',
    '[INFO] Synthesized 3 resource(s) and 1 file(s) to .autessa/manifest.json',
    '[INFO] Stage dev (tn_dev): 1 to create, 1 to update, 0 to delete, 0 unchanged',
    '[INFO]   ~ grant            TeamEditsFaq  VIEW -> EDIT  WIDENS',
    '[INFO] BUILD SUCCESS',
  ].join('\n');

  it('detects the build tool', () => {
    const files = (names: string[]) => ({ exists: (p: string) => names.includes(p) });
    expect(detectBuildTool('', '.', files(['./pom.xml']))).toBe('maven');
    expect(detectBuildTool('auto', 'app/', files(['app/build.gradle.kts']))).toBe('gradle');
    expect(detectBuildTool('auto', '.', files(['./autessa.config.ts', './pom.xml']))).toBe('node');
    expect(detectBuildTool('gradle', '.', files([]))).toBe('gradle');
    expect(() => detectBuildTool('ant', '.', files([]))).toThrow(/build-tool/);
  });

  it('builds Maven and Gradle command lines, preferring the wrapper', () => {
    const base = { command: 'diff' as const, stage: 'dev', dir: '.', prune: true, failOnWidens: true, windows: false };
    expect(jvmCommand({ ...base, tool: 'maven' }, { exists: () => false })).toEqual({
      command: 'mvn',
      args: ['-B', '--no-transfer-progress', 'autessa-cdk:diff', '-Dautessa.stage=dev', '-Dautessa.prune=true', '-Dautessa.failOnWiden=true'],
    });
    expect(jvmCommand({ ...base, tool: 'gradle', command: 'deploy', failOnWidens: true }, { exists: (p) => p === './gradlew' })).toEqual({
      command: './gradlew',
      args: ['--console=plain', 'autessaDeploy', '-Pautessa.stage=dev', '-Pautessa.prune=true'],
    });
    expect(jvmCommand({ ...base, tool: 'maven', command: 'deploy', allowWiden: true }, { exists: () => false }).args).toContain('-Dautessa.allowWiden=true');
    expect(jvmCommand({ ...base, tool: 'gradle', command: 'deploy', allowWiden: true }, { exists: () => false }).args).toContain('-Pautessa.allowWiden=true');
    expect(jvmCommand({ ...base, tool: 'maven', command: 'deploy', allowPurchase: true }, { exists: () => false }).args).toContain('-Dautessa.allowPurchase=true');
    expect(jvmCommand({ ...base, tool: 'gradle', command: 'deploy', allowPurchase: true }, { exists: () => false }).args).toContain('-Pautessa.allowPurchase=true');
    expect(jvmCommand({ ...base, tool: 'maven', command: 'deploy', adopt: true, allowDestructive: true }, { exists: () => false }).args).toEqual(expect.arrayContaining(['-Dautessa.adopt=true', '-Dautessa.allowDestructive=true']));
    expect(jvmCommand({ ...base, tool: 'gradle', command: 'deploy', adopt: true, allowDestructive: true }, { exists: () => false }).args).toEqual(expect.arrayContaining(['-Pautessa.adopt=true', '-Pautessa.allowDestructive=true']));
    expect(jvmCommand({ ...base, tool: 'maven', command: 'diff', adopt: true, allowDestructive: true }, { exists: () => false }).args.join(' ')).not.toMatch(/adopt|allowDestructive/);
    expect(jvmCommand({ ...base, tool: 'maven', command: 'diff', allowPurchase: true }, { exists: () => false }).args).not.toContain('-Dautessa.allowPurchase=true');
  });

  it('reads WIDENS and deployment ids from the plugin output', () => {
    const p = parseJvmOutput(mavenOut + '\n[INFO] Deployment dep_9 started on dev\n[INFO] Deployment dep_9 on dev SUCCEEDED', 0);
    expect(p).toMatchObject({ ok: true, widens: 1, deploymentIds: ['dep_9'] });
    expect(p.report).toContain('Stage dev (tn_dev)');
    expect(p.report).not.toContain('BUILD SUCCESS');
    expect(p.report).not.toContain('Scanning');
    const buy = parseJvmOutput(
      ['[INFO]   + create  PhoneNumber  MainLine', '[INFO]       WILL PURCHASE  a US number', '[INFO] WILL PURCHASE: this deploy costs money (1 change). deploy needs --allow-purchase.'].join('\n'),
      1,
    );
    expect(buy).toMatchObject({ ok: false, purchases: 1 });
    expect(buy.refused).toBeUndefined();
    const refusedBuy = parseJvmOutput(
      ['[INFO]       WILL PURCHASE  a US number', '[ERROR] Refused: a change costs money (WILL PURCHASE). 1 change. To deploy it anyway, rerun with -Dautessa.allowPurchase=true.'].join('\n'),
      1,
    );
    expect(refusedBuy).toMatchObject({ purchases: 1, refused: 'purchase_not_allowed' });
    expect(parseJvmOutput('Refused: a change widens access. 1 change. To deploy it anyway, rerun with -Pautessa.allowWiden=true.', 1).refused).toBe('widens_access');
  });

  it('reads ADOPT and DELETES DATA from the plugin output, and each refusal', () => {
    const marked = parseJvmOutput(
      [
        '[INFO]   + tables           orders                 Already in this tenant.   ADOPT',
        '[INFO]   ~ tables           notes                  -column old (deletes its data)   DELETES DATA',
        "[INFO] 1 change takes over an existing resource (marked ADOPT), and the project's version replaces it. deploy refuses it unless adopt is set.",
        '[INFO] 1 change deletes columns and their data (marked DELETES DATA). deploy refuses it unless allowDestructive is set.',
      ].join('\n'),
      0,
    );
    expect(marked).toMatchObject({ adopts: 1, destructive: 1 });
    expect(parseJvmOutput('Refused: a change takes over an existing resource (ADOPT). To deploy it anyway, rerun with -Dautessa.adopt=true.', 1).refused).toBe('adopt_not_allowed');
    expect(parseJvmOutput('Refused: a change deletes data (DELETES DATA). To deploy it anyway, rerun with -Pautessa.allowDestructive=true.', 1).refused).toBe('destructive_not_allowed');
  });

  it('runs the Maven goal per stage with deploy-key filling unset stage keys', async () => {
    const f = fakes(
      { command: 'diff', stages: 'dev,prod', 'deploy-key': 'dk_shared' },
      { files: ['./pom.xml', './mvnw'], exec: () => ({ code: 0, output: mavenOut }) },
    );
    const r = await run(f.deps);
    expect(r.ok).toBe(true);
    expect(f.calls.diff).toHaveLength(0);
    expect(f.execCalls.map((c) => [c.command, c.args[2], c.args[3]])).toEqual([
      ['./mvnw', 'autessa-cdk:diff', '-Dautessa.stage=dev'],
      ['./mvnw', 'autessa-cdk:diff', '-Dautessa.stage=prod'],
    ]);
    expect(f.execCalls[0]!.env['AUTESSA_DEPLOY_KEY_DEV']).toBe('dk_shared');
    expect(f.execCalls[0]!.env['AUTESSA_DEPLOY_KEY_PROD']).toBe('dk_prod_secret');
    expect(f.outputs['widens']).toBe('true');
    expect(f.summaries[0]).toContain('Ran the Autessa Maven plugin');
    expect(f.summaries[0]).toContain('WIDENS');
  });

  it('fails and stops when the plugin fails', async () => {
    const f = fakes({ command: 'deploy', stages: 'dev,prod', 'build-tool': 'gradle' }, { exec: () => ({ code: 1, output: 'FAILURE: Build failed' }) });
    const r = await run(f.deps);
    expect(r.ok).toBe(false);
    expect(f.execCalls).toHaveLength(1);
    expect(f.execCalls[0]!.command).toBe('gradle');
    expect(f.failed[0]).toMatch(/dev: the Autessa Gradle plugin exited with code 1/);
    expect(r).toMatchObject({ reason: 'error', exitCode: 1 });
  });

  it('maps a refused plugin deploy to exit 3 (widens, which wins) or 4 (purchase)', async () => {
    const buy = '[INFO]   + create  PhoneNumber  MainLine\n[INFO]       WILL PURCHASE  a US number';
    const p4 = fakes({ command: 'deploy', stages: 'dev', 'build-tool': 'maven' }, { exec: () => ({ code: 1, output: buy }) });
    const r4 = await run(p4.deps);
    expect(r4).toMatchObject({ reason: 'purchase_not_allowed', exitCode: 4 });
    expect(p4.failed[0]).toContain('allow-purchase: true');
    const both = fakes({ command: 'deploy', stages: 'dev', 'build-tool': 'maven' }, { exec: () => ({ code: 1, output: `${buy}\n[INFO]       permission TEAM: VIEW -> EDIT  WIDENS ACCESS` }) });
    const r3 = await run(both.deps);
    expect(r3).toMatchObject({ reason: 'widens_access', exitCode: 3 });
    expect(both.failed[0]).toContain('allow-widen: true');
    // The Gradle plugin's own refusal message decides, even with no markers in the report.
    const g = fakes(
      { command: 'deploy', stages: 'dev', 'build-tool': 'gradle' },
      { exec: () => ({ code: 1, output: 'Refused: a change costs money (WILL PURCHASE). To deploy it anyway, rerun with -Pautessa.allowPurchase=true.' }) },
    );
    expect(await run(g.deps)).toMatchObject({ reason: 'purchase_not_allowed', exitCode: 4 });
  });

  it('diff with fail-on-widen exits 3; a deploy that succeeds is 0', async () => {
    const d = fakes({ stages: 'dev', 'fail-on-widen': 'true' }, { widens: 1 });
    expect(await run(d.deps)).toMatchObject({ ok: false, reason: 'widens_access', exitCode: 3 });
    const ok = fakes({ command: 'deploy', stages: 'dev' });
    expect(await run(ok.deps)).toMatchObject({ ok: true, reason: 'ok', exitCode: 0 });
    expect(ok.outputs['reason']).toBe('ok');
    expect(ok.outputs['exit-code']).toBe('0');
  });
});
