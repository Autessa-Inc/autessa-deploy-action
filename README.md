# autessa-deploy-action

The official GitHub Action for the Autessa CDK (Cloud Development Kit), which manages all your Autessa resources as code across as many tenants as you run. On every pull request it posts a comment that shows what would change in each tenant, and marks any change that gives someone more access (**WIDENS ACCESS**), costs money, takes over an existing resource or deletes data. When you merge, it deploys to your stages in order and stops at the first one that fails. It runs TypeScript, YAML, Maven and Gradle projects.

**Site:** https://autessa-inc.github.io/autessa-deploy-action/ | **Docs:** https://docs.autessa.com | **Get an API key:** https://builder.autessa.com/get-api-key | See your credits and limits in [Usage & limits](https://builder.autessa.com/company/usage).

## Contents

- [Quickstart](#quickstart): keys, the workflow, the first pull request
- [What the action does](#what-the-action-does): each event at a glance
- [How Autessa works](#how-autessa-works): companies, tenants and the three kinds of key
- [The deploy action in depth](#the-deploy-action-in-depth): previews, deploys, publishing to the Marketplace, many tenants, the comment, Java projects, keys
- [The Autessa CDK in depth](#the-autessa-cdk-in-depth): the resources it manages, stages, markers, local tests
- [Inputs](#inputs), [Outputs](#outputs) and [Exit codes](#exit-codes)
- [Troubleshooting](#troubleshooting)
- [Notes](#notes) and [Developing](#developing)
- [Glossary](#glossary)
- [Autessa open source](#autessa-open-source) and [License](#license)

## Quickstart

You need an Autessa CDK project in the repo (`autessa.config.ts`, `autessa.yaml`, or a Java project with the Autessa Maven or Gradle plugin) and an `autessa.stages.yaml` that names your stages. New to the CDK? Start with `npx autessa-cdk init agent <name>`, or see [The Autessa CDK in depth](#the-autessa-cdk-in-depth).

**1. Create two kinds of deploy keys per tenant.** A company admin creates them in Autessa under Settings → Deploy keys:

- a preview key with only "Preview changes", for pull requests. Add it as a repository secret: `AUTESSA_PREVIEW_KEY_DEV`, `AUTESSA_PREVIEW_KEY_PROD`.
- a deploy key with "Preview changes" and "Deploy", for merges. Create GitHub environments `dev` and `production` (Settings → Environments; limit them to the `main` branch and add required reviewers if you want them) and add the key as an environment secret: `AUTESSA_DEPLOY_KEY_DEV` in `dev`, `AUTESSA_DEPLOY_KEY_PROD` in `production`.

A pull request job runs the branch's code, so it only ever gets a key that can look, not change. Each job puts its key in the variable your `autessa.stages.yaml` names in `deployKeyEnv` (here `AUTESSA_DEPLOY_KEY_DEV` and `AUTESSA_DEPLOY_KEY_PROD`). Why this split is safe: [Deploy keys, secrets and GitHub permissions](#deploy-keys-secrets-and-github-permissions).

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

**3. Open a pull request.** You get a comment like this, updated in place on every push:

> ## Autessa deploy preview
>
> Preview only. Nothing was changed.
>
> ### Stage `dev` (tenant `tn_dev`)
>
> **2** to create, **0** to update, **0** to delete, **1** permission change, **1 widens access**
>
> > [!WARNING]
> > This deploy gives more access to 1 resource. Review the rows marked **WIDENS ACCESS**.
>
> | Change | Kind | Logical ID | Details |
> |---|---|---|---|
> | create | Table | `Faq` | |
> | create | Grant | `DevelopersEditFaq` | permission: ROLE:Developer: none -> EDIT **WIDENS ACCESS** |

When you merge, the workflow deploys `dev`, then `prod`. If a stage fails, the run stops there. A deploy that widens access, costs money, takes over a resource or deletes data stops after its preview until you allow it: see [Safety refusals](#safety-refusals-widens-access-will-purchase-adopt-deletes-data).

## What the action does

| Event | Step | Key it needs | What happens |
|---|---|---|---|
| Pull request | `command: diff` | "Preview changes" | Previews every stage on the server, comments on the pull request, changes nothing |
| Push to `main` | `command: deploy` | "Preview changes" and "Deploy" | Runs offline checks, previews, refuses risky changes you didn't allow, applies, waits for each deployment |
| Any run | (both) | | Writes the same report to the job summary and sets the [outputs](#outputs); the step exits with the [CDK's exit code](#exit-codes) |

Use `@v0` for the latest fixes, or pin a release such as `@v0.1.1`.

The rest of this page is the full guide: how Autessa works, every feature in depth, and the Autessa CDK.

## How Autessa works

### What Autessa is

Autessa is an enterprise platform for building, securing and running AI agents in production. You build agents, tools, tables and apps in Autessa, or you keep your own agent and use Autessa's services around it: an AI firewall, PII redaction, retrieval, messaging, phone lines, approvals, evals, payments and synthetic data.

This action is a thin client, like every Autessa package. It bundles the Autessa CDK for Node (`@autessa/cdk`) and the shared client (`@autessa/core`), builds your project into a manifest on the runner, and sends it to the Autessa platform, which plans and applies the change. The CDK is the Autessa Cloud Development Kit: it manages all your Autessa resources as code, across as many tenants as you run.

| Where | Address |
|---|---|
| The Autessa web app | https://builder.autessa.com |
| The API (base URL) | https://api.autessa.com (change it with the `base-url` input) |
| Docs | https://docs.autessa.com |
| Get a free developer key | https://builder.autessa.com/get-api-key |
| Credits and limits | https://builder.autessa.com/company/usage ("Usage & limits") |

### Companies, tenants and members

- **Company.** Everything in Autessa belongs to a company. When you sign up, you get a company of your own, and you are its **company admin**.
- **Tenant.** One company's space in Autessa, with its own resources. The CDK names a tenant by the company's id (in `autessa.stages.yaml`, `tenant: <tenant id>`). One CDK project can be deployed to many tenants: one per environment (dev, prod), or a "fanout" group of tenants that all get the same setup.
- **Members, teams and company roles.** People are members of the company. They can be put in teams (also called groups) and given company roles such as `Developer`. Access to a resource can be granted to a member, a team, a company role or the whole company.
- **Company admin.** A company admin creates API keys and deploy keys, binds Agent Cards to keys, and approves changed tool definitions in the firewall.

What a tenant holds (the [CDK chapter](#what-it-manages) lists which of these a project declares):

| Resource | What it is |
|---|---|
| Tables (AutessaDB) | Typed data tables, with row security, masked columns, and optional vector search ("knowledge base") |
| Drives | File storage you can search and read |
| Tools | AutessaScript programs (`.as` files) that agents, apps and other tools call; plus built-in tool types |
| Types | Shared AutessaScript types, kept in the company's script library |
| Agents and managers | AI agents with instructions, a model, tools and a firewall policy; a manager routes work between agents |
| Triggers, schedules, webhooks | Things that start work: a row change, a timer, an incoming HTTP call |
| MCP servers | Outside MCP servers that agents can use |
| Apps | React apps hosted by Autessa, with their own sign-in and grants |
| Phone numbers | Company numbers, routed to an Autessa agent or to your own agent |
| Secrets | Named secret values; code refers to them by name only |
| Connectors | Sign-ins to outside services (Gmail, Outlook, banks), owned by a person and shared on the Connectors tab |
| Firewall policies | The AI Application Firewall's rules |
| Keys | API keys (Settings → API keys) and deploy keys (Settings → Deploy keys) |
| Agent Cards | Payment cards for agents, paid from the company's prepaid balance |

### The three kinds of key

Every call to Autessa carries a key. This action uses **deploy keys** only.

| Key | Format | Who creates it, and where | What it reaches |
|---|---|---|---|
| **Developer key** | `<keyId>:<secret>` | You, on [Get a free API key](https://builder.autessa.com/get-api-key) | It acts as you. It reaches only what you can open |
| **API key** | `<keyId>:<secret>` | A company admin, in Settings → API keys, with the permissions it needs | What its permissions and scopes allow |
| **Deploy key** | `autessa_deploy:<keyId>:<secret>` | A company admin, in Settings → Deploy keys (one per tenant), or with the Autessa CLI (`autessa deploy-keys create`) | Only the CDK's deploy endpoints, for one tenant, with the permissions it was given |

- `diff` needs a deploy key with "Preview changes". `deploy` needs "Preview changes" and "Deploy" (it previews before it applies).
- The key decides the tenant: a deploy key belongs to one tenant, so each stage (and each tenant of a fanout group) needs its own key.
- The key goes in the `Authorization` header exactly as it is, with no `Bearer` prefix, and only to the base URL.
- The action masks every deploy key in the logs: see [Deploy keys, secrets and GitHub permissions](#deploy-keys-secrets-and-github-permissions).

### How the action talks to Autessa

| Behavior | What happens |
|---|---|
| **Requests** | Each request may take up to 120 seconds. Busy (429) and gateway errors (502, 503, 504) are retried with backoff by the shared client |
| **Files** | Tool sources and built app files are content-hashed. The action asks which hashes Autessa is missing and uploads only those, in batches. A manifest over 4 MB is uploaded as a file and sent by its hash |
| **Applying** | Each apply carries a fresh `Idempotency-Key`, so a retried request never applies twice. The action then checks the deployment every 2 seconds until it is `SUCCEEDED`, `FAILED` or `ROLLED_BACK`, for up to 30 minutes |
| **Where it came from** | Each deploy is recorded on the tenant's Deployments page with the source `GITHUB_ACTION`, the repository, ref, commit, actor and a link to the workflow run |
| **Errors** | A failed request fails the step with the error's message, its `Hint:` (what to fix, for example which key permission is missing) and its `Request id:` |
| **Out of credit** | The API answers 402 and the step fails with the hint "This account is out of credit. Add credit to the account, then try again." A 402 is never retried |

## The deploy action in depth

Each part below follows the same order: what it is, what you build with it, how it works, the main operations, what you get back, keys and limits, things to know, and a complete example.

### Previewing changes on pull requests (`command: diff`)

**What it is.** A server-side preview of what a deploy would do in each stage's tenant. Nothing is changed. `diff` is the default `command`.

**What you build with it.** A pull-request check that shows reviewers every table, tool, agent, app, phone number and permission the change would create, update or delete, and that can fail when a change gives anyone more access (`fail-on-widen: true`).

**How it works.**

1. The action reads `stages` and `fanout` (comma- or newline-separated) and picks the engine (`build-tool`, see [Java projects](#java-projects-maven-or-gradle)).
2. For a Node project it builds the project once into `.autessa/manifest.json` and `.autessa/files/`, running `npm run build` in app folders unless `skip-build` is `true`. Later stages reuse that build (a project that exports a function per stage is built again per target).
3. For each stage, then each fanout group, in the order given, and for each tenant in it: it reads that tenant's deploy key, uploads the files Autessa is missing, and asks Autessa for a preview (`POST /clients/deploy/preview`) with the stage's variables, `prune`, its permission-drift setting and `allowPhonePurchase`.
4. It renders each preview as markdown, joins them into one report, writes it to the job summary, sets the outputs and posts or updates the pull-request comment.
5. With `fail-on-widen: true`, any change that widens access fails the step with exit code 3, after every stage was previewed.

**Main operations.** `command: diff` with `stages`, `fanout`, `prune` (preview the deletions a `prune` deploy would make), `fail-on-widen`, `skip-build`, `comment-on-pr`.

**What you get back.** The comment (see [The pull-request comment](#the-pull-request-comment-and-job-summary)), `widens` and `purchases` (`true` or `false`), `changes` (JSON per tenant), `passed`, `reason`, `exit-code`.

**Key, permissions and limits.** A deploy key with "Preview changes" for every tenant previewed. To comment, the job needs `pull-requests: write`.

**Good to know.**

- A preview is made by Autessa against the live tenant, so it also shows changes made by hand in the tenant since the last deploy and permissions that drifted.
- Preview with the same `prune` setting your deploy uses, or the deletions won't show until the deploy.
- A diff never refuses a change: the four markers only stop a deploy. Only `fail-on-widen` turns a marker into a failed check.

**A complete example.**

```yaml
      - uses: Autessa-Inc/autessa-deploy-action@v0
        id: preview
        with:
          command: diff
          stages: dev,prod
          prune: true            # show what a prune deploy would delete
          fail-on-widen: true    # fail the check when anyone gets more access
      - if: steps.preview.outputs.purchases == 'true'
        run: echo "This change buys a phone number. A deploy needs allow-purchase."
```

### Deploying on merge (`command: deploy`)

**What it is.** The step that applies your project to each stage's tenant and waits for the result.

**What you build with it.** Continuous deployment: every merge to `main` goes to `dev`, then (in a later job, behind a GitHub environment with required reviewers if you like) to `prod`, with a record of every deployment on the tenant's Deployments page.

**How it works.** For each stage or fanout group in the order given:

1. **Offline checks.** The CDK checks the project for what a deploy would refuse (bad references, undeclared tables, tools or secrets, scripts that don't parse, too many resources, missing variables). On a problem the step fails with exit code 7 and the report, and nothing is sent to Autessa.
2. **Build and upload.** As for `diff`.
3. **Preview every tenant in the selection.** All tenants of a fanout group are previewed before any is changed.
4. **Refuse what you didn't allow.** If any preview widens access, costs money, adopts a resource or deletes data, and the matching input is not `true`, nothing in that selection is applied. The step fails with the previews in the comment and the exit code of the first refusal in this order: widens (3), purchase (4), adopt (5), deletes data (6). See [Safety refusals](#safety-refusals-widens-access-will-purchase-adopt-deletes-data).
5. **Apply and wait.** Each tenant is applied in turn (`POST /clients/deploy/apply`) and the action waits for its deployment. A deployment that ends in any state other than `SUCCEEDED` fails the step (exit code 1) and stops the run: later tenants and later stages are not touched.

**Main operations.** `command: deploy` with `stages`, `fanout`, `prune` (also delete resources removed from the project), `allow-widen`, `allow-purchase`, `adopt`, `allow-destructive`, `skip-build`.

**What you get back.** The report with a line per tenant, ``**Deployment** `<id>`: SUCCEEDED`` (or the failed status and its error); `deployment-ids` (a JSON array); `changes` with each tenant's `deployment`; `passed`, `reason`, `exit-code`.

**Key, permissions and limits.** A deploy key with "Preview changes" and "Deploy" for every tenant. A stage can only buy a phone number when it sets `allowPhonePurchase: true` in `autessa.stages.yaml` **and** the step sets `allow-purchase: true`. Each deployment is waited on for up to 30 minutes.

**Good to know.**

- Put one stage per job when stages need different keys or environments, as in the quickstart. `stages: dev,prod` in one step also works, with both keys in that job.
- Use `concurrency` with `cancel-in-progress: false` per stage, so a second merge waits for the first deploy instead of racing it.
- Published Autessa agents keep their own copy of each tool as it was when they were published. After a deploy that changes an agent's tools, publish the agent again in Autessa.
- `rollback` is not run by the action. Roll back with the CDK on your machine (`npx autessa-cdk rollback --stage prod`) with a key that has "Roll back".

**A complete example** (a release that is allowed to grant access and buy a number, after review):

```yaml
  deploy-prod:
    needs: deploy-dev
    runs-on: ubuntu-latest
    environment: production          # required reviewers approve here
    concurrency: { group: autessa-deploy-prod, cancel-in-progress: false }
    env:
      AUTESSA_DEPLOY_KEY_PROD: ${{ secrets.AUTESSA_DEPLOY_KEY_PROD }}
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with: { node-version: 24 }
      - run: npm ci
      - uses: Autessa-Inc/autessa-deploy-action@v0
        id: deploy
        with:
          command: deploy
          stages: prod
          prune: true
          allow-widen: true
          allow-purchase: true      # the stage must also set allowPhonePurchase: true
      - run: echo "Deployed ${{ steps.deploy.outputs.deployment-ids }}"
```

### Publishing to the Marketplace (a separate action)

Deploying keeps a project private to your own tenants, and nothing in the deploy action reaches the Marketplace.
Publishing is a second action in this repository, `Autessa-Inc/autessa-deploy-action/publish`, with its own inputs and
its own key scope. Skip this section if you only deploy.

It turns what one stage has deployed into a version of your company's Marketplace listing. The listing is created the
first time and gets a new version after that, so a listing is always exactly what a stage runs. It builds nothing, so it
works the same for Node, Maven and Gradle projects.

Describe the listing in `autessa.listing.yaml`, beside `autessa.stages.yaml`:

```yaml
# autessa.listing.yaml
slug: support-desk            # the listing; created on the first publish
name: Support desk
description: Answers order questions from your FAQ.
longDescription: |
  Longer text shown on the listing page.
tags: [support, faq]
thumbnail: https://example.com/cover.png      # an https URL, or a key from `autessa marketplace upload-listing-image`
screenshots: [https://example.com/one.png]
audience: PUBLIC              # PUBLIC (default), ORGANIZATION or PARTNER_CLIENTS
```

Then publish after the deploy, for example when a release tag is pushed:

```yaml
on:
  push:
    tags: ['v*.*.*']
jobs:
  publish:
    runs-on: ubuntu-latest
    environment: production
    env:
      AUTESSA_DEPLOY_KEY_PROD: ${{ secrets.AUTESSA_DEPLOY_KEY_PROD }}
    steps:
      - uses: actions/checkout@v4
      - uses: Autessa-Inc/autessa-deploy-action@v0
        with: { command: deploy, stages: prod }
      - uses: Autessa-Inc/autessa-deploy-action/publish@v0
        with:
          stage: prod
          changelog: ${{ github.event.head_commit.message }}
          release: review
```

- **Key.** The stage's deploy key needs the "Publish to Marketplace" scope. That scope opens nothing else, and no
  other scope opens publishing, so a key made for deploys cannot publish; the deploy step still needs "Deploy". The key
  acts as the company admin who made it.
- **Version.** `listing-version`, else the tag the workflow runs on (`v1.2.0` or `1.2.0`), else `1.0.0` for a new
  listing and the next patch after that. Publishing a version the listing already has changes nothing, so a re-run is
  safe.
- **Release.** `draft` (the default) keeps the version private to your company's listing editors, `company` shows the
  listing to your company, and `review` submits it: organization listings go live at once, public ones after Autessa
  approves them.
- **What goes in.** The resources the stage's last deploy put there, exported as the web app exports them: never secret
  values, and only what the key's admin can open. The stage's last deploy must have succeeded.
- **The step.** It writes a job summary and leaves the pull-request comment alone.

| Input | Default | What it does |
|---|---|---|
| `stage` | (required) | One stage from `autessa.stages.yaml`. What its last deploy put there becomes the listing version |
| `deploy-key` | (empty) | A key for the stage when its `deployKeyEnv` variable is not set |
| `working-directory` | `.` | The folder with `autessa.stages.yaml` and `autessa.listing.yaml` |
| `listing-version` | (empty: the release tag, else 1.0.0 then the next patch) | The listing version, e.g. `1.2.0` |
| `changelog` | (empty) | What changed in this version |
| `release` | `draft` | `draft`, `company` or `review` |
| `review-notes` | (empty) | With `release: review`: notes for the reviewers |
| `base-url` | (empty: `https://api.autessa.com`) | Override the API base URL |

| Output | What it holds |
|---|---|
| `summary` | The markdown report (also written to the job summary) |
| `listing-id` | The listing's id |
| `listing-version` | The version published (or already there) |
| `listing-created` | `true` when this run created the listing |
| `review-status` | The version's review status |
| `passed`, `reason`, `exit-code` | As in the deploy action: `ok` (0), `error` (1) or `usage` (2) |

Paid listings, deleting a listing and installing one are done in the Autessa web app.

### Safety refusals: WIDENS ACCESS, WILL PURCHASE, ADOPT, DELETES DATA

**What it is.** Four kinds of change that a deploy refuses unless the step allows them. Each is marked in the preview and has its own exit code.

| Marker | Meaning | Input that allows it | Exit code and `reason` without it |
|---|---|---|---|
| **WIDENS ACCESS** | A permission, grant, app grant or app key gives anyone more access | `allow-widen: true` | 3, `widens_access` |
| **WILL PURCHASE** | The change costs money (today: buying a phone number for a `PhoneNumber` with a `requirement`) | `allow-purchase: true`, and the stage sets `allowPhonePurchase: true` | 4, `purchase_not_allowed` |
| **ADOPT** | A table, tool, agent or app is already in the tenant under a project name; the project's version replaces it and the stage owns it from then on | `adopt: true` | 5, `adopt_not_allowed` |
| **DELETES DATA** | A column the project dropped will be deleted with its data | `allow-destructive: true` | 6, `destructive_not_allowed` |

**What you build with it.** A pipeline where routine changes ship on merge, and the rare change that matters waits for a person: they read the comment, then re-run with the input set, or merge a workflow change that sets it for one release.

**How it works.** The deploy previews first. If a preview carries a marker whose input is off, the step stops before anything is applied, puts the previews in the comment, and fails with a line such as `Not deployed (exit 3): prod widens access. Review the preview, then set allow-widen: true to deploy it.` When several apply, the lowest code wins.

**Good to know.** The inputs only work with `command: deploy`. `fail-on-widen` is the matching check for `diff`. If you set `fail-on-widen: true` on a deploy step that also sets `allow-widen: true`, the deploy runs and the step is then marked failed with exit code 3.

### Many tenants: stages and fanout groups

**What it is.** `stages` names single targets from `autessa.stages.yaml`; `fanout` names groups of tenants that all get the same project.

**What you build with it.** One repo that runs `dev` and `prod`, or one product deployed to every customer's tenant ("fanout"), each with its own key.

**How it works.**

```yaml
# autessa.stages.yaml
stages:
  - name: dev
    tenant: <tenant id>
    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV
  - name: prod
    tenant: <tenant id>
    deployKeyEnv: AUTESSA_DEPLOY_KEY_PROD
fanout:
  - name: customers
    tenants: [<tenant id>, <tenant id>]
    deployKeyEnv: AUTESSA_DEPLOY_KEY_FANOUT_{TENANT}
```

1. The action runs every name in `stages`, then every name in `fanout`, in the order you wrote them. At least one of the two must be set (exit code 2 otherwise).
2. A fanout group runs against each of its tenants. In its `deployKeyEnv`, `{TENANT}` is replaced by the tenant id exactly as written in the file, so each tenant reads its own variable.
3. The report has one section per tenant. A fanout tenant is labelled `<group>/<tenant id>`.
4. A deploy stops at the first tenant that fails.

**Key lookup, in order** (Node projects, as the bundled CDK does it):

1. The variable the stage (or fanout group) names in `deployKeyEnv`, when it is set.
2. The `deploy-key` input, when it is set.
3. `AUTESSA_DEPLOY_KEY` from the job's environment (only when `deploy-key` is empty: a set `deploy-key` takes its place).

If none is set the step fails with `No deploy key for <stage>. Set <variable> (or AUTESSA_DEPLOY_KEY).` For Java projects, see [Java projects](#java-projects-maven-or-gradle).

**Good to know.** Because a deploy key belongs to one tenant, use `deploy-key` only when every target in the step is the same tenant. For several tenants, give each its own variable.

**A complete example** (a fanout deploy with one secret per customer tenant):

```yaml
      - uses: Autessa-Inc/autessa-deploy-action@v0
        env:
          AUTESSA_DEPLOY_KEY_FANOUT_tn_acme: ${{ secrets.AUTESSA_DEPLOY_KEY_ACME }}
          AUTESSA_DEPLOY_KEY_FANOUT_tn_globex: ${{ secrets.AUTESSA_DEPLOY_KEY_GLOBEX }}
        with:
          command: deploy
          fanout: customers
```

### The pull-request comment and job summary

**What it is.** One markdown report per run. It is always written to the job summary and the `summary` output, and on pull requests it is posted as a comment.

**How it works.**

1. The report starts with a hidden marker (`<!-- autessa-deploy-action -->`), the title (`Autessa deploy preview` for `diff`, `Autessa deploy` for `deploy`) and a status line: `Preview only. Nothing was changed.`, `Deployed.`, or `**Failed:**` with the reasons.
2. Each tenant gets a section: ``### Stage `<label>` (tenant `<id>`)``, a count line (created, updated, deleted, permission changes, and any widens, WILL PURCHASE, ADOPT and DELETES DATA counts), a caution or warning note for each marker kind, and a table of changes (`Change`, `Kind`, `Logical ID`, `Details`). Details list the changed fields, `**ADOPT** existing resource`, `**DELETES DATA**` with the columns, `**WILL PURCHASE**` with what is bought, and `permission: <who>: <before> -> <after>` with **WIDENS ACCESS** when it widens. A tenant with nothing to change says `No changes.`
3. Permissions changed outside the project are listed under **Permissions changed outside this project (drift)**, and server warnings under **Warnings**.
4. After a deploy, each tenant adds its ``**Deployment** `<id>`: <status>`` line.
5. On a pull request, the action looks for its earlier comment (by the hidden marker) and updates it, or creates one. Pushes have no pull request, so they only write the job summary.

**Key, permissions and limits.** Commenting uses `github-token` (default `${{ github.token }}`) and needs `pull-requests: write`. Set `comment-on-pr: false` to skip it.

**Good to know.** A comment that can't be posted (for example a token without `pull-requests: write`, or a pull request from a fork with a read-only token) is a warning, not a failure. When the step stops on an error (bad inputs, a missing key, a stage name that isn't in the file, failed offline checks, an API error), the error is in the step's log and the comment is not posted or updated. Safety refusals and failed deployments do update the comment.

### Java projects (Maven or Gradle)

For a Java project (the Autessa CDK with its Maven or Gradle plugin), the action runs the plugin instead of the Node CDK. With `build-tool: auto` (the default) it picks:

1. the Node CDK (`@autessa/cdk`) when the folder has `autessa.config.ts`, `.mts`, `.js`, `.mjs`, `autessa.yaml` or `autessa.yml`,
2. otherwise the **Maven plugin** when it has `pom.xml`,
3. otherwise the **Gradle plugin** when it has `build.gradle.kts` or `build.gradle`,
4. otherwise the Node CDK.

Set `build-tool: node`, `maven` or `gradle` to choose explicitly. Any other value fails the step.

For each stage or fanout group, in order, it runs:

| Command | Maven | Gradle |
|---|---|---|
| `diff` | `mvn -B --no-transfer-progress autessa-cdk:diff -Dautessa.stage=<stage>` | `gradle --console=plain autessaDiff -Pautessa.stage=<stage>` |
| `deploy` | `mvn -B --no-transfer-progress autessa-cdk:deploy -Dautessa.stage=<stage>` | `gradle --console=plain autessaDeploy -Pautessa.stage=<stage>` |

The project's wrapper (`./mvnw`, `./gradlew`; `mvnw.cmd`, `gradlew.bat` on Windows runners) is used when it has one. The inputs become plugin properties (`-D` for Maven, `-P` for Gradle):

| Input | Property | Sent with |
|---|---|---|
| `prune` | `autessa.prune=true` | `diff` and `deploy` |
| `fail-on-widen` | `autessa.failOnWiden=true` | `diff` |
| `allow-widen` | `autessa.allowWiden=true` | `deploy` |
| `allow-purchase` | `autessa.allowPurchase=true` | `deploy` |
| `adopt` | `autessa.adopt=true` | `deploy` |
| `allow-destructive` | `autessa.allowDestructive=true` | `deploy` |
| `base-url` | `autessa.baseUrl=<url>` | both |

A fanout group name goes in `autessa.stage` too; the plugin deploys every tenant in it. `skip-build` doesn't apply. When `deploy-key` is set, the action puts it in each target's `deployKeyEnv` variable (or `AUTESSA_DEPLOY_KEY` when the target names none) that is not already set; the plugin then reads its keys itself.

The comment shows the plugin's report for each stage (WIDENS marks changes that widen access, WILL PURCHASE marks changes that cost money, ADOPT marks existing resources it takes over, DELETES DATA marks dropped columns), under `_Ran the Autessa Maven plugin._` (or Gradle), with build-tool noise removed and at most the last 60,000 characters per stage. `deployment-ids` lists the deployments it started. `changes` is `{ stage, widens, purchases, adopts, destructive, deploymentIds, ok }` per stage, because the plugin prints its report rather than returning JSON. When the plugin fails, the action reads its `Refused:` message to set `reason` and the exit code; otherwise it infers them from the markers.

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

### Deploy keys, secrets and GitHub permissions

**What it is.** How the action gets each tenant's key, and how to keep a pull request from ever holding a key that can change a tenant.

**How it works.**

| Permission in Settings → Deploy keys | CLI scope | What the action needs it for |
|---|---|---|
| Preview changes | `DEPLOY_DIFF` | `diff`, and the preview inside every `deploy` |
| Deploy | `DEPLOY_APPLY` | `deploy` |

1. A company admin creates one deploy key per tenant in Settings → Deploy keys, or with the Autessa CLI: `autessa deploy-keys create --name "CI main" --scopes DEPLOY_DIFF,DEPLOY_APPLY --stageName production` (also `list`, `rotate --keyId <keyId>`, `revoke --keyId <keyId>`). `create` and `rotate` print the secret once: save it straight into GitHub secrets.
2. Pull-request jobs get "Preview changes" keys as **repository secrets**, because a pull-request job runs the branch's code (including `npm ci` scripts).
3. Deploy keys live as **environment secrets** in GitHub environments (`dev`, `production`). Environment secrets are only handed to jobs that name the environment; limit the environments to `main` so only push jobs get them.
4. Each job maps its secret to the variable `autessa.stages.yaml` names in `deployKeyEnv`.
5. Before anything runs, the action masks in the logs: the `deploy-key` input, every environment variable whose name starts with `AUTESSA_DEPLOY_KEY`, and every variable a stage or group names in `deployKeyEnv`.

**Good to know.** The workflow needs only `contents: read`, plus `pull-requests: write` on the preview job for the comment. The action itself needs no Autessa developer key or API key.

### Releases and runtime

The action runs on `node24` from the committed `dist/`. Tagged releases are `v0.1.0`, `v0.1.1` and so on. The `v0` tag moves to the newest `v0.x.y`; pin a release (or a commit) to stay on one version.

### Python projects

The action doesn't run Python CDK projects. Run the CLI in your workflow instead; `--yes` is needed because the Python `deploy` asks for confirmation and stops in a non-interactive shell:

```yaml
      - run: pip install autessa-cdk
      - name: Preview
        if: github.event_name == 'pull_request'
        run: autessa-cdk diff --stage dev --fail-on-widen
        env:
          AUTESSA_DEPLOY_KEY_DEV: ${{ secrets.AUTESSA_PREVIEW_KEY_DEV }}   # "Preview changes" only
      - name: Deploy
        if: github.event_name == 'push'
        run: autessa-cdk deploy --stage dev --yes
        env:
          AUTESSA_DEPLOY_KEY_DEV: ${{ secrets.AUTESSA_DEPLOY_KEY_DEV }}    # "Preview changes" and "Deploy"
```

## The Autessa CDK in depth

The Autessa CDK (Cloud Development Kit) manages all your Autessa resources as code, across as many tenants as you run. This action runs it in CI: `command: diff` is `autessa-cdk diff`, and `command: deploy` is `autessa-cdk deploy`, with the same engine, the same output and the same exit codes as on your machine.

You describe your tables, AutessaScript tools, agents, React apps, phone numbers and permissions in TypeScript, Java or Python (or in a YAML file). You test them on your own machine with no account, preview every change against a real tenant, and deploy to one tenant or many. The CDK ships in every SDK: `@autessa/cdk` (TypeScript, `npm install @autessa/cdk`), `com.autessa:autessa-cdk` with a Maven plugin and a Gradle plugin (Java) and `autessa-cdk` (Python, `pip install autessa-cdk`). All three read the same project files, the same test files and the same `autessa.stages.yaml`, and return the same exit codes.

### Why it exists

Without it, every environment is built by hand in the Autessa web app: click the same tables, tools and agents together in dev, then again in staging, then again in production, then again for each customer. Hand-built tenants drift apart, nobody can review a change before it ships, and nobody can say what production looks like. The CDK fixes that:

- **One source of truth.** The repo says what each tenant holds. A pull request shows exactly what will change (this action's comment).
- **Safe by default.** A deploy stops before any change that widens access, costs money, takes over an existing resource or deletes data, until you say so with a flag (an input of this action).
- **Repeatable.** Resources are matched by a stable logical id, so running a deploy again is safe, and a rollback returns to an earlier deployment.
- **Many tenants.** One project deploys to dev and prod, or to a whole group of customer tenants ("fanout").
- **Tested offline.** A local runner runs your tools, apps and agents against a fake Autessa on your machine.

### What it manages

Every resource (a "construct") takes the project, a **logical id** and its settings. The logical id is how deploys match things up: keep it stable. Renaming one means deleting the old resource and creating a new one. In Java a logical id uses letters, digits, `_` and `-`, and starts with a letter.

| Construct | What it is | Main settings |
|---|---|---|
| `Table` | An AutessaDB table | Columns (name, type such as `SHORT_TEXT` or `LONG_TEXT`, nullable, default, indexed, masked, sensitive, select options, comment), indexes, `rowLevelSecurity`, `knowledgeBase`, `vectorize` (columns made searchable), `appendOnly`, tags |
| `Type` | A shared AutessaScript type, kept in the company's script library | `source: 'types/x.as'` or an inline script, name, description |
| `Tool` | An AutessaScript tool from a `.as` file, or a built-in tool type | `source`, input schema (its properties become the tool's arguments), output schema, secrets, `authGate` |
| Saved payment tools | Four small tools: save a payment method link, list, revoke, charge a saved method | `inputs` (optional arguments), `fixed` (a value callers can't change, such as `connectorId`) |
| `Agent` | An AI agent | `instructions`, `model` (`small`, `large` or a model catalog slug), `tools`, `firewall` (a `FirewallPolicy` or its settings), `memory`, knowledge `table`, `mcpServer`; `agent: {...}` passes any other setting and wins over the shorthand |
| `Manager` | Routes work between agents | `agents` |
| `Trigger` | Starts work when a row is inserted, updated or deleted | table, type (`ROW_INSERTED`, `ROW_UPDATED`, `ROW_DELETED`), condition, action (a tool, agent, manager or `updateDb`) |
| `ScheduledEvent`, `Webhook` | Start work on a timer, or on an incoming HTTP call | target, config |
| `McpServer` | An outside MCP server agents can use | `url`, auth type, auth secret |
| `App` | A React app, hosted and published by Autessa | `dir`, `entry`, `outDir` (a static site built locally), `customDomain`, `auth` (`COMPANY_MEMBERS`, `PUBLIC`, `CUSTOM_AUTH` or `TOKEN`), `grants` (the tools, agents, managers and tables its visitors may reach) |
| `PhoneNumber` | A company phone number and where its calls go | an existing `number` (E.164) or a requirement (country, area code, capabilities); routing to an agent or your own websocket agent; voice; greeting |
| `FirewallPolicy` | Named firewall settings shared between agents | `policy` (mode, fail mode, sections, rules; for example `injectionThreshold` plus a `BLOCK` rule on `injection.score`) |
| `Role`, row-level security | Which table rows people see. A role's `permissions` are `<table>_READ` or `<table>_WRITE` (or `TABLE_READ` for every table) | Not a company role, so it can't be a grant's principal |
| `Grant` | Access to a resource | principal: a company role, a team (group), a member email, or the whole company; level `VIEW`, `USE`, `EDIT`, `ADMIN` (`READ`, `WRITE`, `PUBLISH` for tables and apps) |
| `ApiKeyScope` | Which resources an existing API key can reach | the key's name, resources and levels |
| `AppKey` | A scoped key a deploy makes and seals in a Secret; nobody sees the value | secret name, allowed hosts, bound tools, scopes, rate limits, `rotation` (change it to make a new key) |
| `SecretRef` | An existing Autessa Secret, by name only | Deploy checks it exists; it never creates one or reads a value |
| Variable | A value that differs per stage | `project.variable('greeting')` gives `{{greeting}}`, usable inside any string |

Two more pieces of the platform the CDK covers:

- **Caller checks (`authGate`).** A tool with an `APP_RECORD` gate runs only after the caller keys in what you ask for (for example a six-digit PIN). Your verifier tool checks it and answers `{ verified, subject }`; `subject` always fills the argument you name, so the agent can't open anyone else's record, and the digits stay out of transcripts.
- **References (`{{ref:<logicalId>}}`).** A tool's source or an app's files can't hold an id you don't know yet. Write `{{ref:LookupOrder}}` and the deploy fills in the tenant's id once everything exists, so tools can even call each other in a circle. A reference can name a table, tool, agent, manager, schedule, webhook, MCP server or app. Secrets are referenced as `{{secret:<name>}}`.

### Project layout

```
autessa.config.ts | your AutessaProject class | autessa.config.py   the resources (or autessa.yaml)
autessa.stages.yaml                       the tenants you deploy to, their key variables and values
tools/*.as  types/*.as                    AutessaScript sources
apps/<name>/                              React apps
tests/**/*.test.yaml                      offline tests (same format in every language)
autessa.dev.yaml (or autessa.dev.ts)      sample data and sign-ins for `dev`
.env.test                                 secret values for local tests only (keep out of git)
.autessa/                                 build output (add to .gitignore)
```

Point the action at this folder with `working-directory` (default `.`). In Java the project is a class that implements `AutessaProject`, listed in `src/main/resources/META-INF/services/com.autessa.cdk.AutessaProject`. Any language can describe the project in `autessa.yaml` instead (the Manifest v2 shape); `pull` writes one for you, and a YAML project needs no `npm ci` in the workflow.

`build` writes **Manifest v2**, the format the deploy API takes (its schema is at `GET /clients/deploy/schema`): resources, a top-level `apps` list, `permissions`, `firewallPolicies`, `variables` and content-hashed files in `.autessa/files/`. A manifest over 4 MB is uploaded as a file and sent by its hash. Anything the build leaves out (such as a `FirewallPolicy` no agent uses) is listed as a warning.

### Stages, tenants and fanout

```yaml
stages:
  - name: dev
    tenant: <tenant id>
    deployKeyEnv: AUTESSA_DEPLOY_KEY_DEV
    variables: { model: "small" }
  - name: prod
    tenant: <tenant id>
    deployKeyEnv: AUTESSA_DEPLOY_KEY_PROD
    variables: { model: "large" }
    permissions: { drift: report }      # report (default) or reset
    allowPhonePurchase: false           # true lets deploy buy a number (still needs allow-purchase)
    limits: { maxTools: N }             # only if Autessa raised your company's tool limit to N
fanout:                                 # the same project, many tenants
  - name: customers
    tenants: [<tenant id>, <tenant id>]
    deployKeyEnv: AUTESSA_DEPLOY_KEY_FANOUT_{TENANT}
```

- A **stage** is one named target: a tenant, the environment variable that holds its deploy key, and its variable values. Every stage needs a `name` and a `tenant`. The file can also be named `autessa.stages.yml`.
- A **fanout** group deploys the same project to every tenant in the list. Every group needs a `name` and at least one tenant. The action's `fanout` input (the CLI's `--fanout <group>`) runs against all of them. A fanout deploy stops at the first tenant that fails.
- **The key decides the tenant.** Autessa doesn't tell the CDK which tenant a key belongs to: the key you give a stage is the tenant it changes. Keep one variable per tenant. The lookup order is in [Many tenants](#many-tenants-stages-and-fanout-groups).
- **Variables.** Placeholders are written `{{name}}`. The manifest keeps them; `diff` and `deploy` send the stage's values and the server fills them in. Older `{{var.name}}` and `${var.name}` forms are rewritten by `build`. A required variable with no value and no default stops the command before anything is sent.
- **Settings that differ by tenant beyond strings.** Export a function instead of a project; it runs once per target and gets `{ stage, tenant, variables }`.
- **Permission drift.** `permissions: { drift: report | reset }` is sent with every preview and deploy (as `permissionDrift`, `REPORT` or `RESET`). `report` is the default. `diff` lists drift next to the planned changes.
- **Tool limit.** `limits.maxTools` must be a whole number above 0.

### The command lifecycle

| Command | What it does |
|---|---|
| `init agent <name>` | Writes a working agent project into `./<name>`: one agent, one tool (`tools/lookup.as`), a firewall policy, a `dev` stage, a test file and a README. Never overwrites a file |
| `test` | Runs `tests/**/*.test.yaml` against a local fake Autessa: no account, no network. `--only <text>` picks cases |
| `test --before-deploy` | Builds, then checks offline for what a deploy would refuse (exit 7 on a problem) |
| `chat <Agent>` | Talks to a project agent here: Autessa answers each turn as it would for the deployed agent; the tools run locally. `--stub` needs no key. `--stage <name>` chats with it in that stage's tenant instead |
| `dev` | Serves the project's apps locally (from port 5400 up) against the fake, with sample data and a sign-in picker |
| `build` | Writes `.autessa/manifest.json` and `.autessa/files/`, checked against the Manifest v2 schema. Offline |
| `diff --stage X` | A server-side preview: creates, updates, deletes, permission changes and drift, with markers. **The action's `command: diff`** |
| `deploy --stage X` | Runs the offline checks, uploads only files Autessa doesn't have, previews, applies and waits. `--prune` also deletes resources removed from the project. **The action's `command: deploy`** |
| `rollback --stage X [--to <id>]` | Goes back to the previous deployment, or the one you name |
| `deployments --stage X` | Lists recent deployments |
| `pull --stage X [--resources a,b]` | Exports a tenant into `autessa.yaml` plus tool sources and app files. `--resources` takes logical ids or kinds, and what they depend on comes too |
| `adopt-app <app> --stage X` | (TypeScript) Brings an app built in the web app under a repo: writes a project, a README and a GitHub deploy workflow, then checks it offline. Only reads from the tenant |

How to run them: `npx autessa-cdk <command>` (TypeScript), `mvn autessa-cdk:<command>` with `-Dautessa.<option>` (Maven), `gradle autessa<Command>` with `-Pautessa.<option>` (Gradle), `autessa-cdk <command>` (Python). Common flags: `--json` (machine-readable output), `--fail-on-widen`, `--skip-build` (don't build apps), `--skip-checks`, `-C <dir>` (another project folder). Each action input maps to one flag: `prune` → `--prune`, `allow-widen` → `--allow-widen`, `allow-purchase` → `--allow-purchase`, `adopt` → `--adopt`, `allow-destructive` → `--allow-destructive`, `fail-on-widen` → `--fail-on-widen`, `skip-build` → `--skip-build`, `working-directory` → `-C`, `stages` → `--stage`, `fanout` → `--fanout`.

Each deploy and rollback is recorded on the tenant's Deployments page with its source: `CLI`, `GITHUB_ACTION` (this action, with the repo, ref, commit, actor and run link) or `API`.

### Reading a diff

On your machine, `npx autessa-cdk diff --stage dev` prints:

```
Stage dev (tenant tn_dev)
  + create  tables  Faq
  + create  tools   LookupOrder
  + create  agents  SupportAgent
  + create  grant   Faq
      permission ROLE:Developer: none -> EDIT  WIDENS ACCESS

Summary: 4 to create, 0 to update, 0 to delete, 1 permission change (1 widens access)
```

The action shows the same preview as a markdown table (see [The pull-request comment](#the-pull-request-comment-and-job-summary)). The four markers and their exit codes are in [Safety refusals](#safety-refusals-widens-access-will-purchase-adopt-deletes-data); the Python and Java CDKs print `WIDENS` instead of `WIDENS ACCESS`.

Other exit codes: 0 OK; 1 a request failed or a deployment didn't succeed; 2 usage (bad flags or project files; in the action, a bad `command` or no `stages` and no `fanout`); 7 the offline checks found a problem. When several refusals apply, the lowest code wins. `diff --fail-on-widen` exits 3, which fails a pull-request check.

`diff` also shows `edited in the tenant` for a resource changed by hand since the last deploy (the deploy replaces those edits), names columns the project never declared (left alone), and stops on a change Autessa can't make in place (a new column type, masking an existing column) with what to do instead.

### Deploy keys

A company admin creates one deploy key per tenant in Settings → Deploy keys, or with the Autessa CLI:

```bash
autessa deploy-keys create --name "CI main" --scopes DEPLOY_DIFF,DEPLOY_APPLY --stageName production
autessa deploy-keys list
autessa deploy-keys rotate --keyId <keyId>
autessa deploy-keys revoke --keyId <keyId>
```

| Permission in Settings | CLI scope | Allows |
|---|---|---|
| Preview changes | `DEPLOY_DIFF` | `diff` |
| Deploy | `DEPLOY_APPLY` | `deploy` |
| Download | `DEPLOY_PULL` | `pull` |
| Roll back | `DEPLOY_ROLLBACK` | `rollback` |
| Run agents locally | `MODEL_TURN` | `chat` on Autessa's models |
| Chat with agents from your machine | `HARNESS_CHAT` | `chat --stage` |

Deploy keys look like `autessa_deploy:<keyId>:<secret>` and are sent as they are. `create` and `rotate` print the secret once: save it straight into your CI's secret store. Scripts, agents and apps can't run these commands. Give pull-request jobs a "Preview changes" key only. An `AppKey` deploy needs a key whose owner is a company admin.

### Local testing and the local runner

`test`, `dev` and `chat` run your tools in a local runner against a fake Autessa. TypeScript runs it in Node; Java runs it inside the JVM; Python needs Node 18 or later on the PATH (a bundled Node runner). Run `npx autessa-cdk test` in your pull-request workflow before the preview step to catch mistakes with no key at all.

| Your code uses | Locally |
|---|---|
| Tables | In memory, built from your `Table` definitions: column types, required columns, select options, append-only, masked columns, row security |
| `tools.invokeById`, `tools.invokeAll` | Calls between project tools through `{{ref:...}}` |
| Table triggers | A tool trigger runs right after the tool that wrote the row |
| `secrets.*` | Values from `.env.test`, by the `SecretRef` name |
| `llm`, `agents`, `api.*`, SMS, email, `autessa.*` | Stubs you define; every call is recorded; an unanswered call fails |
| `Date`, `Math.random`, `waitUtils.sleep` | A fake clock you set and move |
| `bank.*`, `payments.*` (TypeScript) | A fake bank from the test's `bank` block |

Production rules apply locally: scripts are synchronous, with no filesystem, network, `fetch`, timers or `require`; a script time limit (60 seconds by default); private addresses blocked; undeclared tables, tools and secrets fail as in a tenant.

A test case names a tool (`run:`), its `inputs`, who runs it (`as:` a role, a user, `{anonymous: true}` or `{system: true}`), `seed` rows, `stubs`, and `expect` (response, rows, calls, changes, logs, error). Matchers: `$contains`, `$matches`, `$any`, `$absent`, `$gte`, `$lte`. An unknown key is an error, so typos can't pass. Tests can also be written in code with a harness (`createHarness`, `Harness.load`, `Harness.of`).

`test --before-deploy` (and every `deploy`, including this action's) checks offline for: bad `{{ref:...}}` and `{{secret:...}}`, undeclared tables, tools and secrets, scripts that don't parse, `tools.invoke` (the helper is `tools.invokeById`), `seedData` (a deploy refuses it), indexes on missing columns, more than 500 resources or 200 tools (unless `limits.maxTools`), missing required variables, and permissions, apps or gates that name something missing.

**What local testing can't prove:** the tenant's script engine, speed and real limits, real model behavior (agents are stubbed in `test` unless a case sets `models: autessa`), outside services, SQL joins, aggregates and vector search, grants and API key scopes, schedules firing on their own. Run it in a tenant before you rely on it; run `diff` too.

### Agents in code and chat

```bash
npx autessa-cdk init agent order-helper   # Maven: mvn com.autessa:autessa-cdk-maven-plugin:0.1.0:init -Dautessa.template=agent -Dautessa.name=order-helper
cd order-helper
npx autessa-cdk test                      # offline: the model is stubbed
npx autessa-cdk chat OrderHelper          # Autessa answers as it would the deployed agent; tools run here
npx autessa-cdk diff --stage dev
npx autessa-cdk deploy --stage dev
```

`chat` sends each turn to Autessa with the agent's settings exactly as the project defines them; the answer uses the same instructions, model and firewall as the deployed agent, and only the tool calls run locally (each is printed). The loop ends at a reply with no tool calls, or at the agent's `maxIterations` (default 30). Agents that search a knowledge table, use an MCP server or call built-in tools such as email run only in a tenant: use `chat --stage <name>`, which creates one agent named `local-harness-agent` in that tenant and deploys nothing.

**Published agents keep their tools.** A published agent keeps its own copy of each tool as it was when published. After a deploy that changes an agent's tools, publish the agent again in Autessa.

### Bring an existing app under a repo (TypeScript)

`npx autessa-cdk adopt-app "Customer Portal" --stage prod --tenant <tenant id>` writes `autessa.yaml` with the app and everything it uses (under the logical ids the tenant already knows), the tool sources and app files, `autessa.stages.yaml`, a `.github/workflows/deploy.yml` with split keys, `package.json`, `.gitignore` and a README. The first deploy needs `--adopt` (the action's `adopt: true`). It publishes the app's draft, may lose binary files in the export, leaves visitor grants as they are, and from then on web-app edits are overwritten by each deploy.

### The same project in TypeScript and Java

TypeScript (`autessa.config.ts`):

```ts
import { Project, Table, Tool, Agent, Grant } from '@autessa/cdk';

const project = new Project({ name: 'support-desk' });
const greeting = project.variable('greeting');

const faq = new Table(project, 'Faq', {
  columns: [{ name: 'question', type: 'SHORT_TEXT' }, { name: 'answer', type: 'LONG_TEXT' }],
  vectorize: ['answer'],
});
const lookup = new Tool(project, 'LookupOrder', { source: 'tools/lookup-order.as', inputSchema: { type: 'object', properties: { orderId: { type: 'string' } } } });
new Agent(project, 'SupportAgent', { instructions: `Start with: ${greeting}`, model: 'small', tools: [lookup], table: faq });
new Grant(project, 'DevelopersEditFaq', { principal: { companyRole: 'Developer' }, resource: faq, level: 'EDIT' });

export default project;
```

Java (a class listed in `META-INF/services/com.autessa.cdk.AutessaProject`):

```java
package com.example;

import com.autessa.cdk.*;

public class SupportDesk implements AutessaProject {
  public Project define() {
    Project p = Project.create("support-desk");
    Table tickets = p.table("tickets").column("subject", ColumnType.SHORT_TEXT).column("body", ColumnType.LONG_TEXT);
    Tool triage = p.tool("triage").description("Sorts a ticket").source("tools/triage.as");
    p.agent("support").instructions("Help with billing. Be brief.").tools(triage).knowledge(tickets);
    return p;
  }
}
```

The tool source is AutessaScript, the same in every language (`tools/lookup-order.as`):

```js
response.setResponse({ orderId: variables.get('orderId'), status: 'shipped' });
```

With `autessa.stages.yaml` naming a `dev` stage (with a `greeting` variable) and `AUTESSA_DEPLOY_KEY_DEV` set, the quickstart workflow previews this project on every pull request and deploys it on merge. The grant widens access, so the first deploy needs `allow-widen: true` (`--allow-widen` on the CLI). Locally: `npx autessa-cdk diff --stage dev` then `deploy`, or `mvn autessa-cdk:diff -Dautessa.stage=dev` then `autessa-cdk:deploy`.

From code, without the CLI: `diff`, `deploy` and `renderDiffMarkdown` (TypeScript; this action is built on them), `AutessaCommands`, `DeployClient` and `DiffPrinter` (Java), `build`, `DeployClient` and `format_diff` (Python). A complete project to start from is `autessa-cdk-sample`: a help desk with 62 tools, two apps, an agent and 138 offline tests.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `command` | `diff` | `diff` previews; `deploy` applies. Anything else fails with exit code 2 |
| `stages` | (empty) | Comma- or newline-separated stages from `autessa.stages.yaml`, run in order |
| `fanout` | (empty) | Comma- or newline-separated fanout groups, run after `stages`. Each one runs against every tenant in the group. Set `stages`, `fanout` or both |
| `deploy-key` | (empty) | A key for any stage whose `deployKeyEnv` variable is not set. See [the key lookup](#many-tenants-stages-and-fanout-groups) |
| `working-directory` | `.` | The folder with `autessa.config.ts`, `autessa.yaml`, `pom.xml` or `build.gradle(.kts)`. Python CDK projects aren't supported by this action; see [Python projects](#python-projects) |
| `build-tool` | `auto` | `auto`, `node`, `maven` or `gradle`. See [Java projects](#java-projects-maven-or-gradle) |
| `prune` | `false` | Also delete resources removed from the project. With `diff`, the preview shows those deletions |
| `allow-widen` | `false` | `deploy`: apply even when a change widens access. Without it, a deploy that widens access stops after the preview and fails the step |
| `allow-purchase` | `false` | `deploy`: apply even when a change costs money (today only buying a phone number, marked **WILL PURCHASE**). Without it, such a deploy stops after the preview and fails the step. The stage must also set `allowPhonePurchase: true` in `autessa.stages.yaml` |
| `adopt` | `false` | `deploy`: take over resources already in the tenant under the project's names (marked **ADOPT**); the project's version replaces them. Without it, such a deploy stops after the preview and fails the step |
| `allow-destructive` | `false` | `deploy`: delete the columns the project dropped, with their data (marked **DELETES DATA**). Without it, such a deploy stops after the preview and fails the step |
| `fail-on-widen` | `false` | `diff`: fail the check when any change widens access |
| `skip-build` | `false` | Don't run `npm run build` in app folders; use what is already built (Node projects only) |
| `comment-on-pr` | `true` | Post or update the PR comment |
| `github-token` | `${{ github.token }}` | Used to comment. Needs `pull-requests: write` |
| `base-url` | (empty: `https://api.autessa.com`) | Override the API base URL |

Boolean inputs are on for `true`, `yes` or `1` (any case).

## Outputs

| Output | What it holds |
|---|---|
| `summary` | The markdown report (also written to the job summary) |
| `changes` | JSON, one entry per tenant: `{ stage, tenant, summary, changes, deployment? }`. `summary` counts `create`, `update`, `delete`, `unchanged`, `permissionChanges`, `widens`, `drifted`, `purchases`, `adopts` and `destructive`. Java projects: one entry per stage, `{ stage, widens, purchases, adopts, destructive, deploymentIds, ok }` |
| `widens` | `true` when any change widens access |
| `purchases` | `true` when any change costs money (**WILL PURCHASE**) |
| `deployment-ids` | JSON array of deployment ids (deploy only) |
| `passed` | `true` when every step succeeded |
| `reason` | Why the step ended: `ok`, `error`, `usage`, `widens_access`, `purchase_not_allowed`, `adopt_not_allowed`, `destructive_not_allowed` or `checks_failed` |
| `exit-code` | The exit code for `reason` (see below); the step exits with it |

`passed`, `reason` and `exit-code` are always set. When the step stops on an error (bad inputs, a missing key, failed offline checks, an API error), the other outputs are not set. Safety refusals and failed deployments set them all.

### Exit codes

The same as `autessa-cdk` and the Maven and Gradle plugins:

| Code | `reason` | Meaning |
|---|---|---|
| 0 | `ok` | OK |
| 1 | `error` | A request failed, a deployment didn't end `SUCCEEDED`, or a setting such as `build-tool` is wrong |
| 2 | `usage` | Bad inputs: a `command` other than `diff` or `deploy`, or neither `stages` nor `fanout` |
| 3 | `widens_access` | Refused: a change widens access (`deploy` without `allow-widen`, or `diff` with `fail-on-widen`) |
| 4 | `purchase_not_allowed` | Refused: a change costs money (`deploy` without `allow-purchase`) |
| 5 | `adopt_not_allowed` | Refused: a change takes over an existing resource (`deploy` without `adopt`) |
| 6 | `destructive_not_allowed` | Refused: a change deletes data (`deploy` without `allow-destructive`) |
| 7 | `checks_failed` | Not deployed: the offline checks found problems, listed in the step's error. Nothing was sent to Autessa. If your company's tool limit is above the default, set `limits: { maxTools: N }` on the stage |

When several refusals apply, the lowest code wins.

## Troubleshooting

| You see | What to do |
|---|---|
| `Set "stages" (for example "dev,prod") or "fanout".` | Add `stages` or `fanout` to the step |
| `No deploy key for <stage>. Set <variable> (or AUTESSA_DEPLOY_KEY).` | Map the right secret to the variable the stage names in `deployKeyEnv`, in that job's `env` |
| `No stage "<name>" in autessa.stages.yaml.` / `No fanout group "<name>"` | The name in `stages` or `fanout` isn't in the file, or `working-directory` points at another folder |
| `Loading autessa.config.ts needs @autessa/cdk installed in the project.` | Run `npm ci` (with `@autessa/cdk` in `package.json`) before the action, or use `autessa.yaml` |
| `Not deployed (exit 3..6): ...` | A safety refusal: review the preview in the comment, then set the input the message names |
| `Not deployed: the offline checks found problems.` (exit 7) | Fix what the report lists; run `npx autessa-cdk test --before-deploy` locally to see it faster |
| `Missing values for variable(s): ...` | Add them under the stage's `variables` in `autessa.stages.yaml` |
| `Could not post the PR comment: ...` (a warning) | Give the job `pull-requests: write`, or set `comment-on-pr: false` |
| An error with `Hint:` and `Request id:` | Follow the hint (often a key without the right permission); quote the request id to Autessa support |

## Notes

- Deploy keys are masked in logs, including any variable a stage names in `deployKeyEnv`. For Node projects each stage reads its key from the variable named in `autessa.stages.yaml`, falling back to `deploy-key`, then `AUTESSA_DEPLOY_KEY`.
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

`package.json` declares `@autessa/core` and `@autessa/cdk` as `^0.2.1` ranges. `package-lock.json` pins `@autessa/core` and `@autessa/agents` to their published versions on npm. `@autessa/cdk` is still pinned to a packed build in `vendor/autessa-cdk-0.1.0.tgz` (from autessa-js `main`), because the Marketplace publish step (`publish/`) needs `publish()`, which `@autessa/cdk` 0.1.0 on npm does not have yet. Once a `@autessa/cdk` release with `publish()` is on npm, run `npm install @autessa/cdk@<that version>`, delete `vendor/`, and rebuild. To build against other unreleased changes from a sibling `autessa-js` checkout, run the optional local pack step `npm run vendor` (or `npm run vendor -- <path-to-autessa-js>`): it builds and packs the packages listed in `scripts/vendor-autessa.mjs` into `vendor/` and re-pins the lockfile to those tarballs.

## Glossary

| Term | Meaning |
|---|---|
| **ADOPT** | A diff marker: a resource already exists in the tenant under a project name, and the deploy will take it over. Needs `adopt: true` (exit code 5 without it). |
| **Agent** | An AI agent in Autessa: instructions, a model, tools, optional memory and knowledge table, and a firewall policy. |
| **AppKey** | A scoped key a CDK deploy creates and seals in a Secret, so tools can use it without anyone seeing its value. |
| **AutessaDB** | Autessa's database. Its tables hold rows with typed columns, row security and optional vector search. |
| **AutessaScript** | The language of Autessa tools (`.as` files): modern JavaScript run synchronously in a sandbox, with helpers such as `variables`, `response`, `api`, `llm`, `secrets` and the `autessa.*` SDK. |
| **CDK** | The Autessa Cloud Development Kit: manages all your Autessa resources as code, across as many tenants as you run. This action runs it in CI. |
| **Company** | An organization in Autessa. You get one when you sign up. Its space is a tenant. |
| **Company admin** | A member who can create API keys and deploy keys, bind Agent Cards, and approve changed tool definitions. |
| **Construct** | One resource declared in a CDK project (`Table`, `Tool`, `Agent`...), identified by a logical id. |
| **DELETES DATA** | A diff marker: a dropped column will be deleted with its data. Needs `allow-destructive: true` (exit code 6 without it). |
| **Deploy key** | A key for the CDK only, one per tenant, created by a company admin in Settings → Deploy keys. Format `autessa_deploy:<keyId>:<secret>`. Permissions include "Preview changes" and "Deploy". |
| **Deployment** | One applied deploy or rollback, with an id and a status (`SUCCEEDED`, `FAILED`, `ROLLED_BACK`), listed on the tenant's Deployments page. |
| **Developer key** | Your own key from "Get a free API key". It acts as you. Not used by this action. |
| **Diff** | The CDK's server-side preview of what a deploy would create, update and delete, with access changes and markers. |
| **Drift** | Permissions changed in the tenant outside the project. Reported (or reset) per the stage's `permissions.drift`. |
| **Fanout** | A group of tenants in `autessa.stages.yaml` that all get the same project. Each tenant needs its own deploy key. |
| **GitHub environment** | A named GitHub deployment target (`dev`, `production`) whose secrets only reach jobs that name it, optionally with branch limits and required reviewers. |
| **Local runner** | The CDK's offline fake Autessa that runs your tools, apps and agents for `test`, `dev` and `chat`. |
| **Logical id** | The stable name of a construct in a CDK project. Deploys match resources by it; renaming means delete and create. |
| **Manifest v2** | The JSON the CDK `build` writes and the deploy API takes (`.autessa/manifest.json`). |
| **Offline checks** | What every deploy checks on the runner before sending anything (exit code 7 on a problem). |
| **Stage** | A named deploy target in `autessa.stages.yaml`: a tenant, the variable holding its deploy key, and its variable values. |
| **Tenant** | One company's space in Autessa, holding its tables, tools, agents, apps, keys and settings. The CDK names it by the company id. |
| **Tool** | A unit of work an agent, app or other tool can call: an AutessaScript program or a built-in tool type. |
| **WIDENS ACCESS** | A diff marker (printed `WIDENS` by the Python and Java CDKs): the change gives someone more access. Needs `allow-widen: true` (exit code 3 without it). |
| **WILL PURCHASE** | A diff marker: the change costs money (buying a phone number). Needs `allow-purchase: true` and the stage's `allowPhonePurchase: true` (exit code 4 without it). |

## Autessa open source

Every Autessa SDK and integration connects to the Autessa platform with an Autessa API key ([get a free developer key](https://builder.autessa.com/get-api-key)). Browse them all, each with its own docs site, at [autessa-inc.github.io](https://autessa-inc.github.io/).

| Repo | What it is | Install |
|---|---|---|
| [autessa-python](https://autessa-inc.github.io/autessa-python/) ([GitHub](https://github.com/Autessa-Inc/autessa-python)) | Python SDK: firewall, redaction, retrieval, messaging, phone, evals, approvals, Agent Cards, agents, synthetic data | `pip install autessa-sdk` |
| [autessa-java](https://autessa-inc.github.io/autessa-java/) ([GitHub](https://github.com/Autessa-Inc/autessa-java)) | Java SDK, with a Spring Boot starter for Spring AI | `com.autessa:autessa-sdk` (BOM `com.autessa:autessa-bom`) |
| [autessa-js](https://autessa-inc.github.io/autessa-js/) ([GitHub](https://github.com/Autessa-Inc/autessa-js)) | TypeScript and JavaScript SDK | `npm install @autessa/sdk` |
| Autessa CDK | Your Autessa tenant as code (tables, tools, agents, apps, phone numbers, permissions) in Python, TypeScript and Java | See [the Autessa CDK in every language](#the-autessa-cdk-in-every-language) |
| [autessa-cdk-sample](https://autessa-inc.github.io/autessa-cdk-sample/) ([GitHub](https://github.com/Autessa-Inc/autessa-cdk-sample)) | A complete help desk built with the CDK, as a template | `git clone https://github.com/Autessa-Inc/autessa-cdk-sample` |
| [langchain-autessa](https://autessa-inc.github.io/langchain-autessa/) ([GitHub](https://github.com/Autessa-Inc/langchain-autessa)) | LangChain and LangGraph, in Python and TypeScript | `pip install langchain-autessa`, `npm install @autessa/langchain` |
| [autessa-ai-sdk](https://autessa-inc.github.io/autessa-ai-sdk/) ([GitHub](https://github.com/Autessa-Inc/autessa-ai-sdk)) | Vercel AI SDK middleware and tools | `npm install @autessa/ai-sdk` |
| [pipecat-autessa](https://autessa-inc.github.io/pipecat-autessa/) ([GitHub](https://github.com/Autessa-Inc/pipecat-autessa)) | Pipecat voice agents | `pip install pipecat-autessa-firewall` (also `-redact`, `-phone`, `-evals`, `-cards`) |
| [livekit-plugins-autessa](https://autessa-inc.github.io/livekit-plugins-autessa/) ([GitHub](https://github.com/Autessa-Inc/livekit-plugins-autessa)) | LiveKit Agents voice agents | `pip install livekit-plugins-autessa` |
| [autessa-litellm-guardrail](https://autessa-inc.github.io/autessa-litellm-guardrail/) ([GitHub](https://github.com/Autessa-Inc/autessa-litellm-guardrail)) | Guardrail service for the LiteLLM proxy | `pip install autessa-litellm-guardrail`, or the Docker image |
| [autessa-mcp](https://autessa-inc.github.io/autessa-mcp/) ([GitHub](https://github.com/Autessa-Inc/autessa-mcp)) | An MCP server with your Autessa tools, and a firewall proxy for any MCP server | `npx -y @autessa/mcp-tools`, `npx -y @autessa/mcp-firewall` |
| [autessa-deploy-action](https://autessa-inc.github.io/autessa-deploy-action/) ([GitHub](https://github.com/Autessa-Inc/autessa-deploy-action)) | GitHub Action: CDK diff on every pull request, deploy on merge | `uses: Autessa-Inc/autessa-deploy-action@v0` |
| [autessa-eval-action](https://autessa-inc.github.io/autessa-eval-action/) ([GitHub](https://github.com/Autessa-Inc/autessa-eval-action)) | GitHub Action: attack tests and grading on every pull request | `uses: Autessa-Inc/autessa-eval-action@v0` |
| [autessa-examples](https://autessa-inc.github.io/autessa-examples/) ([GitHub](https://github.com/Autessa-Inc/autessa-examples)) | Runnable examples in Python, Java and TypeScript | `git clone https://github.com/Autessa-Inc/autessa-examples` |

### The Autessa CDK in every language

| Language | Install | Preview, then deploy |
|---|---|---|
| Python | `pip install autessa-cdk` | `autessa-cdk diff --stage dev`, then `autessa-cdk deploy --stage dev` |
| TypeScript | `npm install @autessa/cdk` | `npx autessa-cdk diff --stage dev`, then `npx autessa-cdk deploy --stage dev` |
| Java (Maven) | `com.autessa:autessa-cdk` and the plugin `com.autessa:autessa-cdk-maven-plugin` | `mvn autessa-cdk:diff -Dautessa.stage=dev`, then `mvn autessa-cdk:deploy -Dautessa.stage=dev` |
| Java (Gradle) | `id("com.autessa.cdk") version "0.2.1"` and `com.autessa:autessa-cdk` | `gradle autessaDiff -Pautessa.stage=dev`, then `gradle autessaDeploy -Pautessa.stage=dev` |

Docs per language: [Python](https://github.com/Autessa-Inc/autessa-python/tree/main/packages/autessa-cdk), [TypeScript](https://github.com/Autessa-Inc/autessa-js/tree/main/packages/cdk), [Java](https://github.com/Autessa-Inc/autessa-java/tree/main/autessa-cdk). A complete project to start from: [autessa-cdk-sample](https://github.com/Autessa-Inc/autessa-cdk-sample). In CI: [autessa-deploy-action](https://github.com/Autessa-Inc/autessa-deploy-action) for TypeScript and Java projects; for Python, run `autessa-cdk diff --stage dev`, then `autessa-cdk deploy --stage dev --yes` in your workflow (`--yes` because CI has no terminal to confirm the deploy in).

## License

Apache-2.0.
