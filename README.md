# autessa-deploy-action

A GitHub Action that runs the Autessa CDK. Every pull request gets a comment showing what would change in each tenant, with any change that gives someone more access marked **WIDENS ACCESS**. Merges deploy to your stages in order.

> Early release (0.x). Use @v0 to get fixes within 0.x, or pin a release such as @v0.1.1.

**Docs:** https://docs.autessa.com | **Get an API key:** https://builder.autessa.com/get-api-key | See your credits and limits in [Usage & limits](https://builder.autessa.com/company/usage).

It runs the same engine as `npx autessa-cdk diff` and `npx autessa-cdk deploy` from [`@autessa/cdk`](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/cdk), so the output matches what you see locally.

## Use it today

This repo is private, so `uses: Autessa-Inc/autessa-deploy-action@v0` won't resolve from your repository yet. Until release, check the action out with a token that can read this repo, then run that copy. Add a repository secret `AUTESSA_ACTION_READ_TOKEN`, and swap each `uses: Autessa-Inc/autessa-deploy-action@v0` line in the workflows below for these two steps, keeping its `with:` block on the second step:

```yaml
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
        with:
          repository: Autessa-Inc/autessa-deploy-action
          ref: main
          token: ${{ secrets.AUTESSA_ACTION_READ_TOKEN }}
          path: .autessa-action
      - uses: ./.autessa-action
```

Keep your own `actions/checkout` step first. After release, the `uses: Autessa-Inc/autessa-deploy-action@v0` line works as written.

## Quickstart

**1. Create two kinds of deploy keys per tenant.** A company admin creates them in Autessa under Settings → Deploy keys:

- a preview key with only "Preview changes", for pull requests. Add it as a repository secret: `AUTESSA_PREVIEW_KEY_DEV`, `AUTESSA_PREVIEW_KEY_PROD`.
- a deploy key with "Preview changes" and "Deploy", for merges. Create GitHub environments `dev` and `production` (Settings → Environments; limit them to the `main` branch and add required reviewers if you want them) and add the key as an environment secret: `AUTESSA_DEPLOY_KEY_DEV` in `dev`, `AUTESSA_DEPLOY_KEY_PROD` in `production`.

Why split them: a pull request job runs code from the branch (including `npm ci` scripts), so it only ever gets a key that can look, not change.
Environment secrets are only handed to jobs that name the environment, and those run only on pushes to `main`.
`concurrency` makes a second merge wait for the first deploy to a stage instead of racing it.

Each job puts its key in the variable your `autessa.stages.yaml` names in `deployKeyEnv` (here `AUTESSA_DEPLOY_KEY_DEV` and `AUTESSA_DEPLOY_KEY_PROD`).

**2. Add the workflow** as `.github/workflows/autessa-deploy.yml`:

```yaml
name: Autessa deploy
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read

jobs:
  # Pull requests: preview only, with "Preview changes" keys (repository secrets).
  preview:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    concurrency:
      group: autessa-preview-${{ github.ref }}
      cancel-in-progress: true
    env:
      AUTESSA_DEPLOY_KEY_DEV: ${{ secrets.AUTESSA_PREVIEW_KEY_DEV }}
      AUTESSA_DEPLOY_KEY_PROD: ${{ secrets.AUTESSA_PREVIEW_KEY_PROD }}
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with: { node-version: 24 }
      - run: npm ci   # only needed for autessa.config.ts projects
      - uses: Autessa-Inc/autessa-deploy-action@v0
        with:
          command: diff
          stages: dev,prod

  # Merges to main: deploy each stage with its "Deploy" key, kept in a GitHub environment.
  deploy-dev:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    environment: dev
    concurrency:
      group: autessa-deploy-dev
      cancel-in-progress: false
    env:
      AUTESSA_DEPLOY_KEY_DEV: ${{ secrets.AUTESSA_DEPLOY_KEY_DEV }}
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with: { node-version: 24 }
      - run: npm ci
      - uses: Autessa-Inc/autessa-deploy-action@v0
        with:
          command: deploy
          stages: dev

  deploy-prod:
    needs: deploy-dev
    runs-on: ubuntu-latest
    environment: production
    concurrency:
      group: autessa-deploy-prod
      cancel-in-progress: false
    env:
      AUTESSA_DEPLOY_KEY_PROD: ${{ secrets.AUTESSA_DEPLOY_KEY_PROD }}
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with: { node-version: 24 }
      - run: npm ci
      - uses: Autessa-Inc/autessa-deploy-action@v0
        with:
          command: deploy
          stages: prod
```

**3. Open a pull request.** You get a comment like this, which is updated in place on every push:

> ## Autessa deploy preview
>
> Preview only. Nothing was changed.
>
> ### Stage `dev` (tenant `tn_dev`)
>
> **1** to create, **1** to update, **0** to delete, **1** permission change, **1 widens access**
>
> | Change | Kind | Logical ID | Details |
> |---|---|---|---|
> | create | Table | `Faq` | |
> | update | Grant | `TeamEditsFaq` | permission: VIEW -> EDIT **WIDENS ACCESS** |

When you merge, the workflow deploys `dev`, then `prod`. If a stage fails, the run stops there.

A change that costs money, such as buying a phone number for a `PhoneNumber` with a `requirement`, shows in the comment as **WILL PURCHASE** under a caution note. The deploy runs it only when the stage sets `allowPhonePurchase: true` and the step sets `allow-purchase: true`; otherwise it stops after the preview.

A resource already in the tenant under a project name shows as **ADOPT**, and a column the project dropped shows as **DELETES DATA**. The deploy takes them on only when the step sets `adopt: true` and `allow-destructive: true`; otherwise it stops after the preview and fails the step, with exit code 5 or 6.

## Java projects (Maven or Gradle)

For a Java project (the Autessa CDK with its Maven or Gradle plugin), the action runs the plugin instead of the Node CDK. With `build-tool: auto` (the default) it picks:

1. the Node CDK (`@autessa/cdk`) when the folder has `autessa.config.*` or `autessa.yaml`,
2. otherwise the **Maven plugin** when it has `pom.xml`,
3. otherwise the **Gradle plugin** when it has `build.gradle.kts` or `build.gradle`.

Set `build-tool: maven` or `build-tool: gradle` to choose explicitly.

For each stage or fanout group, in order, it runs:

| Command | Maven | Gradle |
|---|---|---|
| `diff` | `mvn -B autessa-cdk:diff -Dautessa.stage=<stage>` | `gradle autessaDiff -Pautessa.stage=<stage>` |
| `deploy` | `mvn -B autessa-cdk:deploy -Dautessa.stage=<stage>` | `gradle autessaDeploy -Pautessa.stage=<stage>` |

The project's wrapper (`./mvnw`, `./gradlew`) is used when it has one. `prune`, `fail-on-widen`, `allow-widen`, `allow-purchase`, `adopt`, `allow-destructive` and `base-url` become `autessa.prune`, `autessa.failOnWiden`, `autessa.allowWiden`, `autessa.allowPurchase`, `autessa.adopt`, `autessa.allowDestructive` and `autessa.baseUrl` (`-D` for Maven, `-P` for Gradle). A fanout group name goes in `autessa.stage` too; the plugin deploys every tenant in it. When `deploy-key` is set, the action puts it in each stage's `deployKeyEnv` variable that is not already set.

The PR comment shows the plugin's report for each stage (WIDENS marks changes that widen access, WILL PURCHASE marks changes that cost money, ADOPT marks existing resources it takes over, DELETES DATA marks dropped columns), and `deployment-ids` lists the deployments it started. `changes` is `{ stage, widens, purchases, adopts, destructive, deploymentIds, ok }` per stage, because the plugin prints its report rather than returning JSON.

The plugin must be in your build (see the autessa-java Maven and Gradle plugin READMEs), and the job needs Java:

```yaml
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: actions/setup-java@cf277c60eb25467037889841efdb72551f06f6c3 # v4.9.1
        with: { distribution: temurin, java-version: 21, cache: maven }
      - uses: Autessa-Inc/autessa-deploy-action@v0
        with:
          command: diff   # deploy in the push jobs, as in the quickstart
          stages: dev,prod
```

Split the keys and jobs the same way as in the quickstart; only the setup steps change.

## Inputs

| Input | Default | |
|---|---|---|
| `command` | `diff` | `diff` previews; `deploy` applies |
| `stages` | | Comma-separated stages from `autessa.stages.yaml`, run in order |
| `fanout` | | Comma-separated fanout groups. Each one runs against every tenant in the group |
| `deploy-key` | | A key for any stage whose `deployKeyEnv` variable is not set |
| `working-directory` | `.` | The folder with `autessa.config.ts`, `autessa.yaml`, `pom.xml` or `build.gradle(.kts)` |
| `build-tool` | `auto` | `auto`, `node`, `maven` or `gradle`. See [Java projects](#java-projects-maven-or-gradle) |
| `prune` | `false` | When deploying, also delete resources removed from the project |
| `allow-widen` | `false` | `deploy`: apply even when a change widens access. Without it, a deploy that widens access stops after the preview and fails the step |
| `allow-purchase` | `false` | `deploy`: apply even when a change costs money (today only buying a phone number, marked **WILL PURCHASE**). Without it, such a deploy stops after the preview and fails the step. The stage must also set `allowPhonePurchase: true` in `autessa.stages.yaml` |
| `adopt` | `false` | `deploy`: take over resources already in the tenant under the project's names (marked **ADOPT**); the project's version replaces them. Without it, such a deploy stops after the preview and fails the step |
| `allow-destructive` | `false` | `deploy`: delete the columns the project dropped, with their data (marked **DELETES DATA**). Without it, such a deploy stops after the preview and fails the step |
| `fail-on-widen` | `false` | `diff`: fail the check when any change widens access |
| `skip-build` | `false` | Don't build app folders (Node projects only) |
| `comment-on-pr` | `true` | Post or update the PR comment |
| `github-token` | `${{ github.token }}` | Used to comment. Needs `pull-requests: write` |
| `base-url` | | Override the API base URL |

## Outputs

| Output | |
|---|---|
| `summary` | The markdown above (also written to the job summary) |
| `changes` | JSON, one entry per tenant: `{ stage, tenant, summary, changes, deployment? }` |
| `widens` | `true` when any change widens access |
| `purchases` | `true` when any change costs money (**WILL PURCHASE**) |
| `deployment-ids` | JSON array of deployment ids |
| `passed` | `true` when every step succeeded |
| `reason` | Why the step ended: `ok`, `error`, `usage`, `widens_access`, `purchase_not_allowed`, `adopt_not_allowed`, `destructive_not_allowed` or `checks_failed` |
| `exit-code` | The exit code for `reason` (see below); the step exits with it |

### Exit codes

The same as `autessa-cdk` and the Maven and Gradle plugins:

| Code | `reason` | Meaning |
|---|---|---|
| 0 | `ok` | OK |
| 1 | `error` | A request failed, or a deployment ended FAILED |
| 2 | `usage` | Bad inputs (for example no `stages`) |
| 3 | `widens_access` | Refused: a change widens access (`deploy` without `allow-widen`, or `diff` with `fail-on-widen`) |
| 4 | `purchase_not_allowed` | Refused: a change costs money (`deploy` without `allow-purchase`) |
| 5 | `adopt_not_allowed` | Refused: a change takes over an existing resource (`deploy` without `adopt`) |
| 6 | `destructive_not_allowed` | Refused: a change deletes data (`deploy` without `allow-destructive`) |
| 7 | `checks_failed` | Not deployed: the offline checks found problems, listed in the step's error. Nothing was sent to Autessa. If your company's tool limit is above the default, set `limits: { maxTools: N }` on the stage |

When several refusals apply, the lowest code wins.

## Notes

- Deploy keys are masked in logs, including any variable a stage names in `deployKeyEnv`. Each stage reads its key from the env variable named in `autessa.stages.yaml`, falling back to `deploy-key`, then `AUTESSA_DEPLOY_KEY`.
- Projects written as `autessa.config.ts` need `npm ci` first so `@autessa/cdk` is installed. Projects written as `autessa.yaml` don't.
- The action runs on `node24`.
- Tagged releases are `v0.1.0` and so on. The `v0` tag moves to the newest `v0.x.y`; pin `@v0.1.0` (or a commit) to stay on one version.
- A copy of the workflow is in [`examples/deploy.yml.example`](examples/deploy.yml.example).

## Developing

```bash
npm install
npm run check    # typecheck, tests, bundle to dist/
```

`dist/` is committed, because Actions run it directly.

`package.json` declares `@autessa/core` and `@autessa/cdk` as `^0.1.0` ranges. Until they are on npm, `package-lock.json` resolves them (and `@autessa/agents`, which `@autessa/cdk` uses) to the packed builds in `vendor/*.tgz`, so `npm install` and `npm ci` work offline. After changing them in a sibling `autessa-js` checkout, run the local pack step `npm run vendor` (or `npm run vendor -- <path-to-autessa-js>`): it builds and packs them into `vendor/` and re-pins the lockfile.

## License

Apache-2.0.
