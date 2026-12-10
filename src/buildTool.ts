/** Which deploy engine runs a project. */
export type BuildTool = 'node' | 'maven' | 'gradle';

export interface ToolFiles {
  exists(path: string): boolean;
}

/** Runs a command and returns its exit code and combined output. */
export type Exec = (
  command: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined> },
) => Promise<{ code: number; output: string }>;

const join = (dir: string, name: string): string => `${dir.replace(/[\\/]+$/, '')}/${name}`;

/**
 * Picks the deploy engine. `auto`: a Node config (autessa.config.ts/js/mjs or autessa.yaml) wins, then
 * pom.xml (the Autessa Maven plugin), then build.gradle(.kts) (the Autessa Gradle plugin).
 */
export function detectBuildTool(choice: string, dir: string, files: ToolFiles): BuildTool {
  const c = (choice || 'auto').trim().toLowerCase();
  if (c === 'node' || c === 'maven' || c === 'gradle') return c;
  if (c !== 'auto') throw new Error(`build-tool must be auto, node, maven or gradle (got "${choice}").`);
  const node = ['autessa.config.ts', 'autessa.config.mts', 'autessa.config.js', 'autessa.config.mjs', 'autessa.yaml', 'autessa.yml'];
  if (node.some((f) => files.exists(join(dir, f)))) return 'node';
  if (files.exists(join(dir, 'pom.xml'))) return 'maven';
  if (files.exists(join(dir, 'build.gradle.kts')) || files.exists(join(dir, 'build.gradle'))) return 'gradle';
  return 'node';
}

export interface JvmRunOptions {
  tool: 'maven' | 'gradle';
  command: 'diff' | 'deploy';
  /** A stage or fanout group name from autessa.stages.yaml. */
  stage: string;
  dir: string;
  prune: boolean;
  failOnWidens: boolean;
  /** deploy: apply even when a change widens access. */
  allowWiden?: boolean;
  /** deploy: apply even when a change costs money (WILL PURCHASE). */
  allowPurchase?: boolean;
  /** deploy: take over resources already in the tenant under the project's names (ADOPT). */
  adopt?: boolean;
  /** deploy: delete the columns the project dropped, with their data (DELETES DATA). */
  allowDestructive?: boolean;
  baseUrl?: string;
  windows: boolean;
}

/**
 * The command line for one stage: `mvn autessa-cdk:<goal> -Dautessa.stage=<stage>` or
 * `gradle autessa<Goal> -Pautessa.stage=<stage>`, using the project's wrapper when it has one.
 */
export function jvmCommand(o: JvmRunOptions, files: ToolFiles): { command: string; args: string[] } {
  const flag = o.tool === 'maven' ? '-D' : '-P';
  const props = [`${flag}autessa.stage=${o.stage}`];
  if (o.prune) props.push(`${flag}autessa.prune=true`);
  if (o.command === 'diff' && o.failOnWidens) props.push(`${flag}autessa.failOnWiden=true`);
  if (o.command === 'deploy' && o.allowWiden) props.push(`${flag}autessa.allowWiden=true`);
  if (o.command === 'deploy' && o.allowPurchase) props.push(`${flag}autessa.allowPurchase=true`);
  if (o.command === 'deploy' && o.adopt) props.push(`${flag}autessa.adopt=true`);
  if (o.command === 'deploy' && o.allowDestructive) props.push(`${flag}autessa.allowDestructive=true`);
  if (o.baseUrl) props.push(`${flag}autessa.baseUrl=${o.baseUrl}`);
  if (o.tool === 'maven') {
    const wrapper = o.windows ? 'mvnw.cmd' : 'mvnw';
    const command = files.exists(join(o.dir, wrapper)) ? (o.windows ? wrapper : `./${wrapper}`) : 'mvn';
    return { command, args: ['-B', '--no-transfer-progress', `autessa-cdk:${o.command}`, ...props] };
  }
  const wrapper = o.windows ? 'gradlew.bat' : 'gradlew';
  const command = files.exists(join(o.dir, wrapper)) ? (o.windows ? wrapper : `./${wrapper}`) : 'gradle';
  const task = `autessa${o.command[0]!.toUpperCase()}${o.command.slice(1)}`;
  return { command, args: ['--console=plain', task, ...props] };
}

export interface JvmResult {
  ok: boolean;
  /** Changes marked WIDENS in the plugin's output. */
  widens: number;
  /** Changes marked WILL PURCHASE in the plugin's output. */
  purchases: number;
  /** Changes marked ADOPT in the plugin's output. */
  adopts: number;
  /** Changes marked DELETES DATA in the plugin's output. */
  destructive: number;
  deploymentIds: string[];
  /** The plugin refused the deploy: its distinct "Refused:" message names the flag to add. */
  refused?: 'widens_access' | 'purchase_not_allowed' | 'adopt_not_allowed' | 'destructive_not_allowed';
  /** The plugin's report, without build-tool noise. */
  report: string;
}

/** Reads the plugin's output: WIDENS markers, deployment ids and the report lines. */
export function parseJvmOutput(output: string, code: number): JvmResult {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.replace(/^\[(INFO|WARNING|ERROR)\]\s?/, (_m, level: string) => (level === 'INFO' ? '' : `${level}: `)))
    .filter((l) => l.trim() && !/^(-{5,}|BUILD |Total time|Finished at|Scanning for projects|Downloading|Downloaded|> Task|\s*\d+ actionable task)/.test(l.trim()));
  const report = lines.filter((l) => !/^\s*(---|\[|<|Building |Compiling |Nothing to compile|Using |Copying |skip non existing)/.test(l)).join('\n');
  const widens = lines.filter((l) => /\bWIDENS\b/.test(l)).length;
  const purchases = lines.filter((l) => /\bWILL PURCHASE\b/.test(l) && !/deploy needs|this deploy costs money|Refused:/i.test(l)).length;
  const adopts = lines.filter((l) => /\s{3}ADOPT(\s{3}|$)/.test(l.trimEnd())).length;
  const destructive = lines.filter((l) => /\s{3}DELETES DATA$/.test(l.trimEnd())).length;
  // The Maven and Gradle plugins fail with one message per refusal (-D for Maven, -P for Gradle).
  const refusal = lines.find((l) => /Refused:.*autessa\.(allowWiden|allowPurchase|adopt|allowDestructive)=true/.test(l));
  const refused = refusal
    ? /allowWiden=true/.test(refusal)
      ? 'widens_access'
      : /allowPurchase=true/.test(refusal)
        ? 'purchase_not_allowed'
        : /adopt=true/.test(refusal)
          ? 'adopt_not_allowed'
          : 'destructive_not_allowed'
    : undefined;
  const ids = new Set<string>();
  for (const l of lines) {
    const m = l.match(/Deployment (\S+) (?:started on|on) /);
    if (m) ids.add(m[1]!);
  }
  return { ok: code === 0, widens, purchases, adopts, destructive, deploymentIds: [...ids], ...(refused && code !== 0 ? { refused } : {}), report };
}
