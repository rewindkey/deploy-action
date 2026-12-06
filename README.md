# rewindkey/deploy-action

Builds and deploys a Rewindkey app from GitHub Actions, with no stored secret.

The action trades the workflow's GitHub identity token for a Rewindkey key that lives 15 minutes and
reaches only the deployment your trust allows, then deploys with the `rewindkey` command line. It uses
no third-party actions.

```yaml
- uses: actions/checkout@<commit id>
- uses: rewindkey/deploy-action@v1
  with:
    app: shop
    team: acct-1234
```

`rewindkey repository setup` opens a pull request that adds the whole workflow for you. The job needs
these permissions: `id-token: write` (the token exchange), `statuses: write` (the commit status
`Rewindkey preview`), `pull-requests: write` (the preview's comment) and `contents: read`.

**Where the key lives.** The exchange is the first step after the guard, before your code or any
dependency's install script has run in the job, so nothing can redirect the request for GitHub's
identity token through `GITHUB_ENV`. The action refuses, before sending anything, a request address
that is not an https address on GitHub's token service (a host under `actions.githubusercontent.com`,
no credentials, no port); GitHub Enterprise Server is not supported. A branch the server says has no
preview stops there, before the installs. The key is a masked step output given to the two steps that
run the command line (the deploy and the comment); it is never written to `GITHUB_ENV`. The action
then installs the CLI into `$RUNNER_TEMP/rewindkey-cli/unpacked` and your dependencies, with GitHub's
identity-token variables removed from those steps, and starts node and the CLI in the steps that hold
the key by absolute paths fixed before any install script ran, so an install script that changes
`PATH` through `GITHUB_PATH` cannot stand in for them.

What stays: `rewindkey deploy` runs your build in a process that holds the key. It does not pass the
key, nor the identity-token variables, to the build's children, but the build is your code and is
trusted with what the key reaches (one deployment, 15 minutes).

## The check action

`rewindkey/deploy-action/check` runs the project's own checks and deploys nothing. It asks for no
identity token (the job needs `contents: read` only) and holds no key:

```yaml
- uses: actions/checkout@<commit id>
  with:
    persist-credentials: false
- uses: rewindkey/deploy-action/check@v1
```

| Step | Runs when | Does |
|---|---|---|
| `install` | `package.json` | `npm ci` with a lockfile, `npm install` without one |
| `install rewindkey` | always | the verified CLI install, so a `build` script may call `rewindkey build` |
| `typecheck`, `build`, `test` | `package.json` | `npm run --if-present <script>`, each its own step: a missing script passes, a failing one is red and named |
| `cargo check` | `Cargo.toml` | `cargo check --target wasm32-wasip1 --all-targets` (`--locked` with a `Cargo.lock`) |
| `cargo test` | `Cargo.toml` | `cargo test` on the runner's own machine |

A project with neither file runs nothing and passes. The job summary lists each step that ran.

| Event | What happens |
|---|---|
| `push` of a branch, or a run on demand (`workflow_dispatch`) of one | `rewindkey deploy`. Your `rewindkey.toml` decides where the branch goes: the production branch deploys to Production, a branch of the preview pattern to its preview, and any other branch deploys nothing (the step ends green with a notice). After a deploy, the preview's comment is written on every open pull request from that branch |
| `pull_request` `opened`, `reopened`, `ready_for_review` (from this repository) | writes the comment for the head branch's preview, or says the branch has no preview. Deploys nothing: the push already did |
| `pull_request` `closed`, `synchronize`, any other action | nothing; a preview ends when its branch is deleted |
| `delete` of a branch | ends that branch's preview, if it has one |
| a branch `rewindkey/setup` or `rewindkey/repair` (push, run on demand, pull request, deletion) | skipped with a notice: both only change the platform's own files |
| a pull request from a fork, any other event | skipped with a notice |
| `pull_request_target` with a head from another repository | refused, no key |

The commit status `Rewindkey preview` links to the address the deploy serves from (the preview's, a
take's included), which the server states in the deploy's answer and the action reads from it; a
failed deploy, a Production deploy and a branch that deployed nothing link to the workflow run.

Trigger the workflow on `push` (all branches), `pull_request` (`opened`, `reopened`,
`ready_for_review`), `delete` and `workflow_dispatch`. Which environment a run on demand may reach is the
server's rule (the exchange), not the action's.

## Inputs

| Input | Meaning |
|---|---|
| `app` | the app to deploy (required) |
| `team` | your Rewindkey team (required) |
| `server` | the Rewindkey API, default `https://api.rewindkey.com` |
| `cli-version` | which command-line release to install (`latest` by default, or a version such as `1.2.3`); its signature and SHA-256 are verified before anything runs |
| `node-version` | the Node version for building a TypeScript app |

## Before the first run

A person with the right to do so adds the trust that lets this repository's workflow deploy:
`rewindkey ci trust github <owner>/<repository> --app <app>`, or ask Claude to propose it and approve
it in your browser. Without it the token exchange is refused and the step says so.

## Tests

`npm test` runs the action's steps against a local stub server and a stub GitHub, with no network.
