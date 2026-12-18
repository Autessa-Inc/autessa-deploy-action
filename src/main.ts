import { EXIT, type EngineOptions, type ListingRelease, type PublishOptions, type PublishResponse, type StagesFile, type Target, type TargetDeploy, type TargetPreview } from '@autessa/cdk';
import { detectBuildTool, jvmCommand, parseJvmOutput, type Exec, type ToolFiles } from './buildTool';

export const MARKER = '<!-- autessa-deploy-action -->';

/** How a workflow names the Marketplace publish action, which lives in this repository's publish/ folder. */
export const PUBLISH_ACTION = 'Autessa-Inc/autessa-deploy-action/publish';

export interface Inputs {
  (name: string): string;
}

export interface PullRequestComments {
  issueNumber: number;
  list(): Promise<Array<{ id: number; body: string | null }>>;
  create(body: string): Promise<void>;
  update(id: number, body: string): Promise<void>;
}

export interface Deps {
  /** Which action is running: this repository's root action (diff and deploy, the default) or publish/ (Marketplace). */
  action?: 'deploy' | 'publish';
  input: Inputs;
  sdk: {
    diff(opts: EngineOptions): Promise<TargetPreview[]>;
    deploy(opts: EngineOptions): Promise<TargetDeploy[]>;
    publish(opts: PublishOptions): Promise<{ target: Target; result: PublishResponse }>;
    renderDiffMarkdown(label: string, tenant: string, preview: TargetPreview['preview']): string;
    loadStages(projectDir: string): StagesFile;
    resolveTargets(stages: StagesFile, sel: { stage?: string; fanout?: string }): Target[];
  };
  /** Runs the Maven or Gradle plugin for Java projects. */
  exec: Exec;
  files: ToolFiles;
  platform: string;
  env: Record<string, string | undefined>;
  github: PullRequestComments | undefined;
  log: {
    info(m: string): void;
    warning(m: string): void;
    setSecret(v: string): void;
    setOutput(name: string, value: string): void;
    setFailed(m: string): void;
    summary(markdown: string): Promise<void>;
  };
}

/** Exit codes shared with the Autessa CLIs (the CDK's table). When both refusals apply, 3 wins. */
export { EXIT };

/** Why the step ended, matching the exit code. */
export type Reason = 'ok' | 'error' | 'usage' | 'widens_access' | 'purchase_not_allowed' | 'adopt_not_allowed' | 'destructive_not_allowed' | 'checks_failed';

/** The CDK's refusals: each carries the previews, and each has its own exit code. */
const REFUSALS = new Set(['widens_access', 'purchase_not_allowed', 'adopt_not_allowed', 'destructive_not_allowed']);

const REASON_CODE: Record<Reason, number> = {
  ok: EXIT.OK,
  error: EXIT.ERROR,
  usage: EXIT.USAGE,
  widens_access: EXIT.WIDENS_ACCESS,
  purchase_not_allowed: EXIT.PURCHASE_NOT_ALLOWED,
  adopt_not_allowed: EXIT.ADOPT_NOT_ALLOWED,
  destructive_not_allowed: EXIT.DESTRUCTIVE_NOT_ALLOWED,
  checks_failed: EXIT.CHECKS_FAILED,
};

class UsageError extends Error {}

export interface RunResult {
  ok: boolean;
  /** Why the step ended: ok, error, usage, widens_access, purchase_not_allowed, adopt_not_allowed or destructive_not_allowed. */
  reason: Reason;
  /** The exit code for `reason` (0 to 7), the same as the CLIs. */
  exitCode: number;
  markdown: string;
  widens: number;
  /** Changes that cost money (WILL PURCHASE). */
  purchases: number;
  deploymentIds: string[];
}

const list = (s: string): string[] =>
  s
    .split(/[,\n]/)
    .map((x) => x.trim())
    .filter(Boolean);

const bool = (s: string, dflt: boolean): boolean => (s === '' ? dflt : /^(true|yes|1)$/i.test(s.trim()));

/** Every deployKeyEnv named in autessa.stages.yaml. A missing or broken stages file is reported later, by the run itself. */
function deployKeyEnvNames(deps: Deps, projectDir: string): string[] {
  try {
    const file = deps.sdk.loadStages(projectDir);
    return [...(file.stages ?? []), ...(file.fanout ?? [])].map((s) => s.deployKeyEnv).filter((n): n is string => !!n);
  } catch {
    return [];
  }
}

/** Runs the action. Never throws: failures are reported through `log.setFailed`. */
export async function run(deps: Deps): Promise<RunResult> {
  const { input, log } = deps;
  const publishing = deps.action === 'publish';
  const command = (input('command') || 'diff').trim().toLowerCase();
  const result: RunResult = { ok: false, reason: 'error', exitCode: EXIT.ERROR, markdown: '', widens: 0, purchases: 0, deploymentIds: [] };
  try {
    if (!publishing && command === 'publish') {
      throw new UsageError(`Publishing to the Marketplace is its own action: use ${PUBLISH_ACTION} with "stage". This action takes command "diff" or "deploy".`);
    }
    if (!publishing && command !== 'diff' && command !== 'deploy') {
      throw new UsageError(`command must be "diff" or "deploy" (got "${command}").`);
    }
    const stages = list(input(publishing ? 'stage' : 'stages'));
    const fanouts = publishing ? [] : list(input('fanout'));
    if (publishing && stages.length !== 1) {
      throw new UsageError('Set "stage" to one stage (for example stage: prod): the stage whose last deploy becomes the listing version.');
    }
    if (!stages.length && !fanouts.length) throw new UsageError('Set "stages" (for example "dev,prod") or "fanout".');

    const deployKey = input('deploy-key').trim();
    if (deployKey) log.setSecret(deployKey);
    for (const [k, v] of Object.entries(deps.env)) {
      if (k.startsWith('AUTESSA_DEPLOY_KEY') && v) log.setSecret(v);
    }
    // Stages can name their key variable anything (deployKeyEnv): mask those values too.
    for (const name of deployKeyEnvNames(deps, input('working-directory') || '.')) {
      const v = deps.env[name];
      if (v) log.setSecret(v);
    }
    const env = { ...deps.env, ...(deployKey ? { AUTESSA_DEPLOY_KEY: deployKey } : {}) };
    const base: EngineOptions = {
      projectDir: input('working-directory') || '.',
      env,
      prune: bool(input('prune'), false),
      log: (l) => log.info(l),
      ...(input('base-url') ? { baseUrl: input('base-url') } : {}),
    };
    if (publishing) return await runPublish(deps, base, stages[0]!, result);
    let skipBuild = bool(input('skip-build'), false);
    const failOnWidens = bool(input('fail-on-widen'), false);
    const allowWiden = bool(input('allow-widen'), false);
    const allowPurchase = bool(input('allow-purchase'), false);
    const adopt = bool(input('adopt'), false);
    const allowDestructive = bool(input('allow-destructive'), false);
    const tool = detectBuildTool(input('build-tool'), base.projectDir!, deps.files);
    if (tool !== 'node') {
      return await runJvm(deps, { tool, command: command as 'diff' | 'deploy', stages, fanouts, base, env, deployKey, failOnWidens, allowWiden, allowPurchase, adopt, allowDestructive, result });
    }

    const sections: string[] = [];
    const failures: string[] = [];
    const changesOut: unknown[] = [];
    let reason: Reason = 'ok';
    const selections = [...stages.map((stage) => ({ stage })), ...fanouts.map((fanout) => ({ fanout }))];
    for (const sel of selections) {
      const opts: EngineOptions = { ...base, ...sel, ...(skipBuild ? { skipBuild: true } : {}), ...(allowWiden ? { allowWiden: true } : {}), ...(allowPurchase ? { allowPurchase: true } : {}), ...(adopt ? { adopt: true } : {}), ...(allowDestructive ? { allowDestructive: true } : {}) };
      const name = 'stage' in sel ? sel.stage : `fanout ${sel.fanout}`;
      log.info(`${command} ${name}`);
      let targets: Array<TargetPreview | TargetDeploy>;
      try {
        targets = command === 'diff' ? await deps.sdk.diff(opts) : await deps.sdk.deploy(opts);
      } catch (e) {
        // deploy refuses a change that widens access unless allow-widen is on, one that costs money
        // unless allow-purchase is on, one that takes over an existing resource unless adopt is on, and
        // one that deletes data unless allow-destructive is on: report the previews.
        const refused = e as Error & { code?: string; previews?: TargetPreview[] };
        if (!REFUSALS.has(refused.code ?? '') || !refused.previews) throw e;
        for (const t of refused.previews) {
          result.widens += t.summary.widens;
          result.purchases += t.summary.purchases ?? 0;
          sections.push(deps.sdk.renderDiffMarkdown(t.target.label, t.target.tenant, t.preview));
          changesOut.push({ stage: t.target.label, tenant: t.target.tenant, summary: t.summary, changes: t.preview.changes ?? [] });
        }
        if (refused.code === 'widens_access') {
          reason = 'widens_access';
          failures.push(`Not deployed (exit 3): ${name} widens access. Review the preview, then set allow-widen: true to deploy it.`);
        } else if (refused.code === 'purchase_not_allowed') {
          reason = 'purchase_not_allowed';
          failures.push(`Not deployed (exit 4): ${name} WILL PURCHASE (it costs money). Review the preview, then set allow-purchase: true to deploy it.`);
        } else if (refused.code === 'adopt_not_allowed') {
          reason = 'adopt_not_allowed';
          failures.push(`Not deployed (exit 5): ${name} takes over existing resources (ADOPT). Review the preview, then set adopt: true to deploy it.`);
        } else {
          reason = 'destructive_not_allowed';
          failures.push(`Not deployed (exit 6): ${name} deletes columns and their data (DELETES DATA). Review the preview, then set allow-destructive: true to deploy it.`);
        }
        break;
      }
      // Apps were built by the first run; later stages reuse the build.
      skipBuild = true;
      for (const t of targets) {
        result.widens += t.summary.widens;
        result.purchases += t.summary.purchases ?? 0;
        let md = deps.sdk.renderDiffMarkdown(t.target.label, t.target.tenant, t.preview);
        const dep = (t as TargetDeploy).deployment;
        if (dep) {
          if (dep.deploymentId) result.deploymentIds.push(dep.deploymentId);
          md += `\n**Deployment** \`${dep.deploymentId}\`: ${dep.status}${dep.error ? ` - ${dep.error}` : ''}\n`;
          if (dep.status !== 'SUCCEEDED') {
            reason = 'error';
            failures.push(`${t.target.label}: deployment ${dep.status}${dep.error ? ` (${dep.error})` : ''}`);
          }
        }
        sections.push(md);
        changesOut.push({ stage: t.target.label, tenant: t.target.tenant, summary: t.summary, changes: t.preview.changes ?? [], ...(dep ? { deployment: dep } : {}) });
      }
      if (failures.length) break;
    }

    if (failOnWidens && result.widens > 0) {
      if (reason === 'ok') reason = 'widens_access';
      failures.push(`${result.widens} change${result.widens === 1 ? '' : 's'} would widen access (fail-on-widen is on, exit 3).`);
    }
    const title = command === 'diff' ? 'Autessa deploy preview' : 'Autessa deploy';
    const status = failures.length ? `**Failed:** ${failures.join('; ')}` : command === 'diff' ? 'Preview only. Nothing was changed.' : 'Deployed.';
    result.markdown = `${MARKER}\n## ${title}\n\n${status}\n\n${sections.join('\n')}`;

    log.setOutput('summary', result.markdown);
    log.setOutput('changes', JSON.stringify(changesOut));
    log.setOutput('widens', String(result.widens > 0));
    log.setOutput('purchases', String(result.purchases > 0));
    log.setOutput('deployment-ids', JSON.stringify(result.deploymentIds));
    await log.summary(result.markdown);
    if (deps.github && bool(input('comment-on-pr'), true)) {
      try {
        await upsertComment(deps.github, result.markdown);
      } catch (e) {
        log.warning(`Could not post the PR comment: ${(e as Error).message}`);
      }
    }
    result.ok = failures.length === 0;
    finish(log, result, result.ok ? 'ok' : reason === 'ok' ? 'error' : reason);
    if (!result.ok) log.setFailed(failures.join('\n'));
    return result;
  } catch (e) {
    const err = e as Error & { hint?: string; requestId?: string; code?: string; report?: string };
    const msg = `${err.message}${err.report ? `\n${err.report}` : ''}${err.hint ? `\nHint: ${err.hint}` : ''}${err.requestId ? `\nRequest id: ${err.requestId}` : ''}`;
    finish(log, result, err.code === 'checks_failed' ? 'checks_failed' : e instanceof UsageError ? 'usage' : 'error');
    log.setFailed(msg);
    result.markdown = `${MARKER}\n## ${publishing ? 'Autessa Marketplace' : 'Autessa deploy'}\n\n**Failed:** ${msg}\n`;
    return result;
  }
}

const RELEASES: readonly ListingRelease[] = ['draft', 'company', 'review'];

/** The listing version: the listing-version input, else the tag a release workflow runs on (v1.2.0 or 1.2.0). */
export function listingVersion(input: Inputs, env: Record<string, string | undefined>): string | undefined {
  const given = input('listing-version').trim();
  if (given) return given;
  if (env['GITHUB_REF_TYPE'] !== 'tag') return undefined;
  return /^v?(\d+\.\d+\.\d+)$/.exec(env['GITHUB_REF_NAME'] ?? '')?.[1];
}

/**
 * The publish action (publish/action.yml): what one stage has deployed becomes a version of the company's Marketplace
 * listing (autessa.listing.yaml), created the first time. Builds nothing, so it is the same for every build tool. The
 * stage's deploy key needs the MARKETPLACE_PUBLISH scope.
 */
async function runPublish(deps: Deps, base: EngineOptions, stage: string, result: RunResult): Promise<RunResult> {
  const { input, log } = deps;
  const release = (input('release') || 'draft').trim().toLowerCase() as ListingRelease;
  if (!RELEASES.includes(release)) throw new UsageError(`release must be draft, company or review (got "${release}").`);
  const version = listingVersion(input, deps.env);
  const changelog = input('changelog').trim();
  const notes = input('review-notes').trim();
  const { target, result: r } = await deps.sdk.publish({
    ...base,
    stage,
    release,
    ...(version ? { version } : {}),
    ...(changelog ? { changelog } : {}),
    ...(notes ? { notes } : {}),
  });
  const what = r.unchanged
    ? `already has version **${r.version}**; nothing was published`
    : `${r.created ? 'was created with' : 'has a new'} version **${r.version}**${r.reviewStatus ? ` (${r.reviewStatus})` : ''}`;
  const lines = [`Listing \`${r.slug}\` ${what}, from stage ${target.label}${r.deploymentId ? ` (deployment \`${r.deploymentId}\`)` : ''}.`];
  for (const w of r.warnings ?? []) {
    lines.push(`- ${w}`);
    log.warning(w);
  }
  result.markdown = `${MARKER}\n## Autessa Marketplace\n\n${lines.join('\n')}\n`;
  log.info(lines[0]!);
  log.setOutput('summary', result.markdown);
  log.setOutput('listing-id', r.templateId ?? '');
  log.setOutput('listing-version', r.version ?? '');
  log.setOutput('listing-created', String(!!r.created));
  log.setOutput('review-status', r.reviewStatus ?? '');
  await log.summary(result.markdown);
  result.ok = true;
  finish(log, result, 'ok');
  return result;
}

/** Sets passed, reason and exit-code on the result and the step outputs. */
function finish(log: Deps['log'], result: RunResult, reason: Reason): void {
  result.reason = reason;
  result.exitCode = REASON_CODE[reason];
  log.setOutput('passed', String(reason === 'ok'));
  log.setOutput('reason', reason);
  log.setOutput('exit-code', String(result.exitCode));
}

interface JvmRun {
  tool: 'maven' | 'gradle';
  command: 'diff' | 'deploy';
  stages: string[];
  fanouts: string[];
  base: EngineOptions;
  env: Record<string, string | undefined>;
  deployKey: string;
  failOnWidens: boolean;
  allowWiden: boolean;
  allowPurchase: boolean;
  adopt: boolean;
  allowDestructive: boolean;
  result: RunResult;
}

/**
 * Java projects: runs the Autessa Maven goals (`autessa-cdk:diff`, `autessa-cdk:deploy`) or Gradle tasks
 * (`autessaDiff`, `autessaDeploy`) once per stage or fanout group, in order.
 */
async function runJvm(deps: Deps, r: JvmRun): Promise<RunResult> {
  const { log } = deps;
  const { result } = r;
  const dir = r.base.projectDir!;
  const env = { ...r.env };
  if (r.deployKey) {
    // The plugin reads each stage's deployKeyEnv. Fill the ones that are not set with deploy-key.
    const stages = deps.sdk.loadStages(dir);
    const sels = [...r.stages.map((stage) => ({ stage })), ...r.fanouts.map((fanout) => ({ fanout }))];
    for (const sel of sels) {
      for (const t of deps.sdk.resolveTargets(stages, sel)) {
        const name = t.deployKeyEnv ?? 'AUTESSA_DEPLOY_KEY';
        if (!env[name]) env[name] = r.deployKey;
      }
    }
  }
  const label = r.tool === 'maven' ? 'Maven' : 'Gradle';
  const sections: string[] = [];
  const failures: string[] = [];
  const changesOut: unknown[] = [];
  let reason: Reason = 'ok';
  for (const stage of [...r.stages, ...r.fanouts]) {
    const { command, args } = jvmCommand(
      {
        tool: r.tool,
        command: r.command,
        stage,
        dir,
        prune: !!r.base.prune,
        failOnWidens: r.failOnWidens,
        allowWiden: r.allowWiden,
        allowPurchase: r.allowPurchase,
        adopt: r.adopt,
        allowDestructive: r.allowDestructive,
        ...(r.base.baseUrl ? { baseUrl: r.base.baseUrl } : {}),
        windows: deps.platform === 'win32',
      },
      deps.files,
    );
    log.info(`${r.command} ${stage}: ${command} ${args.join(' ')}`);
    const { code, output } = await deps.exec(command, args, { cwd: dir, env });
    const parsed = parseJvmOutput(output, code);
    result.widens += parsed.widens;
    result.purchases += parsed.purchases;
    result.deploymentIds.push(...parsed.deploymentIds);
    sections.push(`### ${stage}\n\n\`\`\`\n${parsed.report.slice(-60_000)}\n\`\`\`\n`);
    changesOut.push({ stage, widens: parsed.widens, purchases: parsed.purchases, adopts: parsed.adopts, destructive: parsed.destructive, deploymentIds: parsed.deploymentIds, ok: parsed.ok });
    if (!parsed.ok) {
      // The plugin's own refusal message decides; otherwise infer it from the markers. Widening wins
      // over a purchase, as in the CLIs.
      if (parsed.refused) reason = parsed.refused;
      else if (r.command === 'deploy' && parsed.widens > 0 && !r.allowWiden) reason = 'widens_access';
      else if (r.command === 'deploy' && parsed.purchases > 0 && !r.allowPurchase) reason = 'purchase_not_allowed';
      else if (r.command === 'deploy' && parsed.adopts > 0 && !r.adopt) reason = 'adopt_not_allowed';
      else if (r.command === 'deploy' && parsed.destructive > 0 && !r.allowDestructive) reason = 'destructive_not_allowed';
      else if (r.command === 'diff' && r.failOnWidens && parsed.widens > 0) reason = 'widens_access';
      else reason = 'error';
      const why =
        reason === 'widens_access'
          ? ' (refused, exit 3: a change widens access; set allow-widen: true to deploy it)'
          : reason === 'purchase_not_allowed'
            ? ' (refused, exit 4: a change WILL PURCHASE; set allow-purchase: true to deploy it)'
            : reason === 'adopt_not_allowed'
              ? ' (refused, exit 5: a change takes over an existing resource; set adopt: true to deploy it)'
              : reason === 'destructive_not_allowed'
                ? ' (refused, exit 6: a change deletes data; set allow-destructive: true to deploy it)'
                : '';
      failures.push(`${stage}: the Autessa ${label} plugin exited with code ${code}${why}`);
      break;
    }
  }
  if (r.failOnWidens && result.widens > 0 && !failures.length) {
    reason = 'widens_access';
    failures.push(`${result.widens} change${result.widens === 1 ? '' : 's'} would widen access (fail-on-widen is on, exit 3).`);
  }
  const title = r.command === 'diff' ? 'Autessa deploy preview' : 'Autessa deploy';
  const status = failures.length ? `**Failed:** ${failures.join('; ')}` : r.command === 'diff' ? 'Preview only. Nothing was changed.' : 'Deployed.';
  result.markdown = `${MARKER}\n## ${title}\n\n${status}\n\n_Ran the Autessa ${label} plugin._\n\n${sections.join('\n')}`;
  log.setOutput('summary', result.markdown);
  log.setOutput('changes', JSON.stringify(changesOut));
  log.setOutput('widens', String(result.widens > 0));
  log.setOutput('purchases', String(result.purchases > 0));
  log.setOutput('deployment-ids', JSON.stringify(result.deploymentIds));
  await log.summary(result.markdown);
  if (deps.github && bool(deps.input('comment-on-pr'), true)) {
    try {
      await upsertComment(deps.github, result.markdown);
    } catch (e) {
      log.warning(`Could not post the PR comment: ${(e as Error).message}`);
    }
  }
  result.ok = failures.length === 0;
  finish(log, result, result.ok ? 'ok' : reason === 'ok' ? 'error' : reason);
  if (!result.ok) log.setFailed(failures.join('\n'));
  return result;
}

/** Updates this action's earlier comment on the PR, or creates one. */
export async function upsertComment(gh: PullRequestComments, body: string): Promise<'created' | 'updated'> {
  const existing = (await gh.list()).find((c) => c.body?.includes(MARKER));
  if (existing) {
    await gh.update(existing.id, body);
    return 'updated';
  }
  await gh.create(body);
  return 'created';
}
