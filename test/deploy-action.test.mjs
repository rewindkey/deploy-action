// DeployActionTest: the action's steps against a stub server and a stub GitHub (no network beyond
// loopback): the OIDC exchange, the app and its refusals, the status, and the refusal of a
// pull_request_target with a foreign head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const main = fileURLToPath(new URL("../src/main.mjs", import.meta.url));

function listen(handler) {
  return new Promise((resolve) => {
    const calls = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        calls.push({ method: req.method, url: req.url, headers: req.headers, body });
        handler(req, res, body);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function step(name, env) {
  const dir = mkdtempSync(join(tmpdir(), "action-"));
  const files = { GITHUB_OUTPUT: join(dir, "out"), GITHUB_ENV: join(dir, "env") };
  writeFileSync(files.GITHUB_OUTPUT, "");
  writeFileSync(files.GITHUB_ENV, "");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [main, name], { env: { PATH: process.env.PATH, ...files, ...env } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("exit", (code) => resolve({ code, out, output: readFileSync(files.GITHUB_OUTPUT, "utf8"), envFile: readFileSync(files.GITHUB_ENV, "utf8"), dir }));
  });
}

function event(dir, payload) {
  const path = join(dir, "event.json");
  writeFileSync(path, JSON.stringify(payload));
  return path;
}

const base = { GITHUB_REPOSITORY: "acme/shop" };

test("a push to any branch is a deploy, which the command line maps; a ref that is not a branch is skipped with a notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const e = event(dir, { repository: { default_branch: "main" } });
  for (const [ref, branch] of [["refs/heads/main", "main"], ["refs/heads/preview/api", "preview/api"], ["refs/heads/feature", "feature"], ["refs/heads/preview/take-pay", "preview/take-pay"], ["refs/heads/rewindkey/ws-pay", "rewindkey/ws-pay"]]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: ref, GITHUB_EVENT_PATH: e });
    assert.equal(r.output, `mode=deploy\nbranch=${branch}\npr=\ncommit=\n`, ref);
  }
  for (const ref of ["refs/tags/rewindkey/ws-pay", "refs/tags/v1", "refs/heads/with space", "refs/pull/3/merge"]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: ref, GITHUB_EVENT_PATH: e });
    assert.match(r.output, /mode=skipped/, ref);
    assert.match(r.out, /::notice::/, ref);
  }
});

test("the set-up branch is skipped green with a notice: its push, its pull request in every shape, and its deletion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const push = await step("guard", { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/rewindkey/setup", GITHUB_EVENT_PATH: event(dir, {}) });
  assert.equal(push.code, 0, push.out);
  assert.match(push.output, /mode=skipped\nbranch=\npr=\ncommit=\n/);
  assert.match(push.out, /::notice::the set-up branch rewindkey\/setup/);
  for (const [name, action] of [["pull_request", "opened"], ["pull_request", "reopened"], ["pull_request", "ready_for_review"], ["pull_request_target", "opened"]]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: name, GITHUB_REF: "refs/pull/7/merge", GITHUB_EVENT_PATH: pullRequest(dir, action, "acme/shop", "rewindkey/setup") });
    assert.equal(r.code, 0, `${name} ${action}: ${r.out}`);
    assert.match(r.output, /mode=skipped/, `${name} ${action}`);
    assert.match(r.out, /::notice::the set-up branch/, `${name} ${action}`);
  }
  const gone = await step("guard", { ...base, GITHUB_EVENT_NAME: "delete", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_PATH: event(dir, { ref: "rewindkey/setup", ref_type: "branch" }) });
  assert.match(gone.output, /mode=skipped/);
  // Another branch under the same prefix is an ordinary branch.
  const other = await step("guard", { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/rewindkey/setup-2", GITHUB_EVENT_PATH: event(dir, {}) });
  assert.match(other.output, /mode=deploy/);
  // A fork's pull request from a branch of that name is still the fork's, and a foreign
  // pull_request_target is still refused.
  const fork = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REF: "refs/pull/7/merge", GITHUB_EVENT_PATH: pullRequest(dir, "opened", "stranger/shop", "rewindkey/setup") });
  assert.equal(fork.code, 1);
});

test("pull_request_target with a head from another repository is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const foreign = event(dir, { pull_request: { head: { repo: { full_name: "stranger/shop" } } } });
  const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request_target", GITHUB_REF: "refs/pull/3/merge", GITHUB_EVENT_PATH: foreign });
  assert.equal(r.code, 1);
  assert.match(r.out, /::error::pull_request_target with a head from another repository/);
  assert.equal(r.output, "");
  // A deleted fork has no head repository: the same refusal.
  const gone = event(dir, { pull_request: { head: { repo: null } } });
  assert.equal((await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request_target", GITHUB_EVENT_PATH: gone })).code, 1);
  // The same repository is not a stranger.
  const own = event(dir, { pull_request: { head: { repo: { full_name: "Acme/Shop" } } } });
  const ok = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request_target", GITHUB_EVENT_PATH: own });
  assert.equal(ok.code, 0);
});

const SHA = "3f9c2ab" + "0".repeat(33);
const pullRequest = (dir, action, head = "acme/shop", ref = "preview/api") =>
  event(dir, { action, pull_request: { head: { repo: { full_name: head }, ref, sha: SHA } } });

test("a pull request of this repository asks for the comment of its head branch's preview and deploys nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  for (const action of ["opened", "reopened", "ready_for_review"]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/182/merge", GITHUB_EVENT_PATH: pullRequest(dir, action) });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.output, `mode=comment\nbranch=preview/api\npr=182\ncommit=${SHA}\n`, action);
  }
});

test("a closed pull request and a new commit on it change nothing: the preview ends with its branch, and the push deployed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  for (const action of ["closed", "synchronize", "labeled"]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/9/merge", GITHUB_EVENT_PATH: pullRequest(dir, action) });
    assert.match(r.output, /mode=skipped/, action);
  }
});

test("the deletion of a branch ends the preview of that branch, from the default branch's workflow", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const gone = event(dir, { ref: "preview/api", ref_type: "branch" });
  const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "delete", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_PATH: gone });
  assert.equal(r.output, "mode=preview-end\nbranch=preview/api\npr=\ncommit=\n");
  for (const payload of [{ ref: "v1", ref_type: "tag" }, { ref: "a b", ref_type: "branch" }, {}]) {
    const other = await step("guard", { ...base, GITHUB_EVENT_NAME: "delete", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_PATH: event(dir, payload) });
    assert.match(other.output, /mode=skipped/, JSON.stringify(payload));
  }
});

test("a pull request from a fork, and a ref that is not a pull request's, are skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const fork = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/3/merge", GITHUB_EVENT_PATH: pullRequest(dir, "opened", "stranger/shop") });
  assert.match(fork.output, /mode=skipped/);
  assert.match(fork.out, /::notice::a pull request from a fork gets no preview/);
  const closedFork = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/3/merge", GITHUB_EVENT_PATH: pullRequest(dir, "closed", "stranger/shop") });
  assert.match(closedFork.output, /mode=skipped/);
  for (const ref of ["refs/heads/main", "refs/pull/0/merge", "refs/pull/3/other", "refs/pull/1234567890/merge", "refs/pull/3/merge/../x"]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: ref, GITHUB_EVENT_PATH: pullRequest(dir, "opened") });
    assert.match(r.output, /mode=skipped/, ref);
  }
  // A head branch that could not be a branch name is not passed on, and a head commit that is not
  // hexadecimal is not either.
  const odd = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/5/merge", GITHUB_EVENT_PATH: pullRequest(dir, "opened", "acme/shop", "a b") });
  assert.match(odd.output, /mode=skipped/);
  const sha = event(dir, { action: "opened", pull_request: { head: { repo: { full_name: "acme/shop" }, ref: "preview/x", sha: "x; rm -rf /" } } });
  const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/5/merge", GITHUB_EVENT_PATH: sha });
  assert.match(r.output, /mode=comment\nbranch=preview\/x\npr=5\ncommit=\n/);
});

test("the exchange asks GitHub for the audience of the team, trades it for a key and masks both", async () => {
  const github = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ value: "github.identity.token-abc123" }));
  });
  const server = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ token: "rwk_federated_key_0123456789", kind: "federated" }));
  });
  try {
    const r = await step("exchange", {
      REWINDKEY_SERVER: server.url,
      REWINDKEY_TEAM: "acct-1",
      REWINDKEY_APP: "shop",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url}/token?api-version=2.0`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-xyz",
    });
    assert.equal(r.code, 0, r.out);
    // GitHub was asked for exactly the audience the trust shows.
    const asked = new URL(github.calls[0].url, github.url);
    assert.equal(asked.searchParams.get("audience"), `${server.url}/teams/acct-1`);
    assert.equal(github.calls[0].headers.authorization, "bearer request-token-xyz");
    // The server got the federate grant and nothing else.
    assert.equal(server.calls[0].url, "/admin/v1/token");
    assert.deepEqual(JSON.parse(server.calls[0].body), { grant: "federate", team: "acct-1", subjectToken: "github.identity.token-abc123", app: "shop" });
    // Everything secret is masked, and the key is a step output for the deploy steps, never a line
    // of the job's environment file (finding WF-F1).
    for (const secret of ["request-token-xyz", "github.identity.token-abc123", "rwk_federated_key_0123456789"]) {
      assert.ok(r.out.includes(`::add-mask::${secret}`), secret);
    }
    assert.equal(r.output, "key=rwk_federated_key_0123456789\n");
    assert.equal(r.envFile, "");
    assert.ok(!r.out.includes("REWINDKEY_TOKEN"));
  } finally {
    github.server.close();
    server.server.close();
  }
});

test("the exchange names the app from the input and refuses to ask without one", async () => {
  const github = await listen((req, res) => res.end(JSON.stringify({ value: "github.identity.token-abc123" })));
  const server = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ token: "rwk_n_federated0123456789", kind: "federated", tokenNotice: "shown once" }));
  });
  const env = (more) => ({
    REWINDKEY_SERVER: server.url,
    REWINDKEY_TEAM: "acct-1",
    ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url}/token`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-xyz",
    ...more,
  });
  try {
    assert.equal((await step("exchange", env({ REWINDKEY_APP: "pay" }))).code, 0);
    const sent = JSON.parse(server.calls[0].body);
    assert.equal(sent.app, "pay");
    assert.equal("base" in sent, false);
    // A value that is not a deployment id, or none, is refused here: the server answers 422 without one.
    for (const bad of ["Bad Name", "", "a b"]) {
      const r = await step("exchange", env({ REWINDKEY_APP: bad }));
      assert.equal(r.code, 1, bad);
      assert.match(r.out, /the `app` input is not the id of a Production deployment/);
    }
    assert.equal(server.calls.length, 1);
  } finally {
    github.server.close();
    server.server.close();
  }
});

test("a branch with no preview key is a notice and no key, so nothing deploys; the other refusals fail with the server's words and their advice", async () => {
  const github = await listen((req, res) => res.end(JSON.stringify({ value: "github.identity.token-abc123" })));
  let answer = { status: 403, body: { error: "branch `feature/x` is neither the production branch nor a preview branch", code: "no_preview_key" } };
  const server = await listen((req, res) => {
    res.statusCode = answer.status;
    res.end(JSON.stringify(answer.body));
  });
  const env = {
    REWINDKEY_SERVER: server.url,
    REWINDKEY_TEAM: "acct-1",
    REWINDKEY_APP: "shop",
    ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url}/token`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-xyz",
  };
  try {
    const none = await step("exchange", env);
    assert.equal(none.code, 0, none.out);
    assert.equal(none.output, "nokey=true\n");
    assert.equal(none.envFile, "");
    assert.match(none.out, /::notice::branch `feature\/x` is neither the production branch nor a preview branch/);
    answer = { status: 403, body: { error: "app is not an app this trust may preview", code: "app_refused" } };
    const refused = await step("exchange", env);
    assert.equal(refused.code, 1);
    assert.match(refused.out, /::error::Rewindkey did not give a key \(403 app_refused\): app is not an app this trust may preview; the `app` input must be the Production deployment/);
    assert.equal(refused.output, "");
    answer = { status: 503, body: { error: "the environments of app shop cannot be read now; try again", code: "environments_unreadable" } };
    const unreadable = await step("exchange", env);
    assert.equal(unreadable.code, 1);
    assert.match(unreadable.out, /\(503 environments_unreadable\): the environments of app shop cannot be read now; try again; this is temporary/);
    assert.equal(unreadable.envFile, "");
  } finally {
    github.server.close();
    server.server.close();
  }
});

test("a refused exchange fails the step with the server's sentence and no key", async () => {
  const github = await listen((req, res) => res.end(JSON.stringify({ value: "github.identity.token-abc123" })));
  const server = await listen((req, res) => {
    res.statusCode = 403;
    res.end(JSON.stringify({ error: "no trust matches this repository" }));
  });
  try {
    const r = await step("exchange", {
      REWINDKEY_SERVER: server.url,
      REWINDKEY_TEAM: "acct-1",
      REWINDKEY_APP: "shop",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url}/token`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-xyz",
    });
    assert.equal(r.code, 1);
    assert.match(r.out, /::error::Rewindkey did not give a key \(403\): no trust matches this repository/);
    assert.equal(r.envFile, "");
  } finally {
    github.server.close();
    server.server.close();
  }
});

test("a key or a token that could inject into the environment file is refused", async () => {
  const github = await listen((req, res) => res.end(JSON.stringify({ value: "github.identity.token-abc123" })));
  const server = await listen((req, res) => res.end(JSON.stringify({ token: "good_looking\nPATH=/evil" })));
  try {
    const r = await step("exchange", {
      REWINDKEY_SERVER: server.url,
      REWINDKEY_TEAM: "acct-1",
      REWINDKEY_APP: "shop",
      ACTIONS_ID_TOKEN_REQUEST_URL: `${github.url}/token`,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-xyz",
    });
    assert.equal(r.code, 1);
    assert.equal(r.envFile, "");
    assert.equal(r.output, "");
  } finally {
    github.server.close();
    server.server.close();
  }
});

test("the exchange sends the request token only to GitHub's token service; any other host is refused before a request (WF-F8)", async () => {
  const github = await listen((req, res) => res.end(JSON.stringify({ value: "github.identity.token-abc123" })));
  try {
    const refused = [
      "https://attacker.example/token",
      "https://actions.githubusercontent.com.attacker.example/token",
      "https://attacker.example/x.actions.githubusercontent.com",
      "https://evilactions.githubusercontent.com.example/t",
      "https://user:pw@run.actions.githubusercontent.com/t",
      "https://run.actions.githubusercontent.com:8443/t",
      "http://run.actions.githubusercontent.com/t",
      "https://ghes.example.com/_services/pipelines/t",
      "not a url",
    ];
    for (const url of refused) {
      const r = await step("exchange", { REWINDKEY_SERVER: github.url, REWINDKEY_TEAM: "a1", REWINDKEY_APP: "shop", ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token-xyz" });
      assert.equal(r.code, 1, url);
      assert.match(r.out, /token service|not a web address/, url);
      assert.equal(r.output, "", url);
    }
    assert.equal(github.calls.length, 0, "nothing was sent");
  } finally {
    github.server.close();
  }
});

test("the check of GitHub's token service accepts its hosts", async () => {
  const { checkTokenServiceUrl } = await import("../src/exchange.mjs");
  for (const url of [
    "https://pipelines.actions.githubusercontent.com/abc/_apis/distributedtask/hubs/Actions/plans/1/idtoken?x=1",
    "https://run-actions-1-azure-eastus.actions.githubusercontent.com/123/idtoken",
  ]) {
    assert.equal(checkTokenServiceUrl(url).href, new URL(url).href);
  }
});

test("a plain-http server that is not this machine, and a job with no identity token, are refused", async () => {
  const a = await step("exchange", { REWINDKEY_SERVER: "http://api.rewindkey.example", REWINDKEY_TEAM: "a1", ACTIONS_ID_TOKEN_REQUEST_URL: "http://127.0.0.1:1/t", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" });
  assert.equal(a.code, 1);
  assert.match(a.out, /must be https/);
  const b = await step("exchange", { REWINDKEY_SERVER: "https://api.rewindkey.example", REWINDKEY_TEAM: "a1" });
  assert.equal(b.code, 1);
  assert.match(b.out, /id-token: write/);
});

test("the status is written with the job's own token to the commit", async () => {
  const github = await listen((req, res) => {
    res.statusCode = 201;
    res.end("{}");
  });
  try {
    const r = await step("status", {
      GITHUB_API_URL: github.url,
      GITHUB_REPOSITORY: "acme/shop",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_TOKEN: "job-token",
      GITHUB_RUN_ID: "77",
      DEPLOY_OUTCOME: "success",
    });
    assert.equal(r.code, 0);
    const call = github.calls[0];
    assert.equal(call.url, `/repos/acme/shop/statuses/${"a".repeat(40)}`);
    assert.equal(call.headers.authorization, "Bearer job-token");
    const body = JSON.parse(call.body);
    assert.equal(body.context, "Rewindkey preview");
    assert.equal(body.state, "success");
    assert.match(body.target_url, /actions\/runs\/77$/);
    const failed = await step("status", { GITHUB_API_URL: github.url, GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: "b".repeat(40), GITHUB_TOKEN: "t", GITHUB_RUN_ID: "78", DEPLOY_OUTCOME: "failure" });
    assert.equal(JSON.parse(github.calls[1].body).state, "failure");
    assert.equal(failed.code, 0);
  } finally {
    github.server.close();
  }
});

test("a status GitHub refuses does not fail the job", async () => {
  const github = await listen((req, res) => {
    res.statusCode = 403;
    res.end("{}");
  });
  try {
    const r = await step("status", { GITHUB_API_URL: github.url, GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: "a".repeat(40), GITHUB_TOKEN: "t", GITHUB_RUN_ID: "1", DEPLOY_OUTCOME: "success" });
    assert.equal(r.code, 0);
    assert.match(r.out, /::warning::/);
  } finally {
    github.server.close();
  }
});

function cliThatPrints(dir, { stderr = "", code = 0 } = {}) {
  const log = join(dir, "log");
  const cli = join(dir, "rewindkey-p");
  writeFileSync(cli, `#!/bin/sh\necho "$@ event=$GITHUB_EVENT_NAME ref=$GITHUB_REF_NAME" > ${log}\ncat >&2 <<'ERR'\n${stderr}\nERR\nexit ${code}\n`, { mode: 0o755 });
  return { cli, log };
}

test("the deploy step runs `deploy` for a pushed branch and leaves the mapping to the command line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const { cli, log } = cliThatPrints(dir);
  assert.equal((await step("deploy", { MODE: "deploy", BRANCH: "preview/api", REWINDKEY_CLI: cli })).code, 0);
  assert.match(readFileSync(log, "utf8"), /^deploy --json /);
  for (const branch of ["", "a b", "x".repeat(201)]) {
    assert.equal((await step("deploy", { MODE: "deploy", BRANCH: branch, REWINDKEY_CLI: cli })).code, 1, branch);
  }
});

test("a branch that maps to no environment ends the deploy green with a notice; every other refusal stays a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const none = cliThatPrints(dir, { stderr: JSON.stringify({ error: "branch `x` is neither the production branch", exit: 2, code: "no_environment" }), code: 2 });
  const green = await step("deploy", { MODE: "deploy", BRANCH: "feature/x", REWINDKEY_CLI: none.cli });
  assert.equal(green.code, 0);
  assert.match(green.out, /::notice::branch feature\/x maps to no environment, so nothing was deployed/);
  const other = cliThatPrints(dir, { stderr: JSON.stringify({ error: "the preview name is empty", exit: 2, code: "preview_name_refused" }), code: 2 });
  assert.equal((await step("deploy", { MODE: "deploy", BRANCH: "preview/--", REWINDKEY_CLI: other.cli })).code, 2);
  const failing = cliThatPrints(dir, { code: 3 });
  assert.equal((await step("deploy", { MODE: "deploy", BRANCH: "main", REWINDKEY_CLI: failing.cli })).code, 3);
});

test("a deleted branch ends its preview, named as a push of it would be; nothing to end is not a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const { cli, log } = cliThatPrints(dir);
  assert.equal((await step("deploy", { MODE: "preview-end", BRANCH: "preview/api", REWINDKEY_CLI: cli })).code, 0);
  assert.equal(readFileSync(log, "utf8").trim(), "preview end --yes --json event=push ref=preview/api");
  const nothing = cliThatPrints(dir, { code: 2 });
  const r = await step("deploy", { MODE: "preview-end", BRANCH: "feature/x", REWINDKEY_CLI: nothing.cli });
  assert.equal(r.code, 0);
  assert.match(r.out, /::notice::branch feature\/x has no preview to end/);
  assert.equal((await step("deploy", { MODE: "preview-end", BRANCH: "a b", REWINDKEY_CLI: cli })).code, 1);
});

const SERVER_COMMENT = (marker = "<!-- rewindkey-preview:shop-api -->") => ({
  comment: { marker, body: `${marker}\n**rewindkey preview**  https://shop-api.rewindkey.app\n` },
});

function fakeCli(answer, code = 0, stderr = "") {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const cli = join(dir, "rewindkey");
  const log = join(dir, "log");
  writeFileSync(cli, `#!/bin/sh\necho "$@ event=$GITHUB_EVENT_NAME ref=$GITHUB_REF_NAME" > ${log}\ncat <<'JSON'\n${JSON.stringify(answer)}\nJSON\ncat >&2 <<'ERR'\n${stderr}\nERR\nexit ${code}\n`, { mode: 0o755 });
  return { cli, log };
}

const commentEnv = (github, cli, more = {}) => ({
  GITHUB_API_URL: github.url,
  GITHUB_REPOSITORY: "acme/shop",
  GITHUB_TOKEN: "job-token",
  BRANCH: "preview/api",
  PR: "182",
  COMMIT: SHA,
  REWINDKEY_CLI: cli,
  ...more,
});

test("the comment is created once and then updated in place, found by the server's marker among the bot's comments only", async () => {
  const marker = "<!-- rewindkey-preview:shop-api -->";
  let existing = [{ id: 5, user: { login: "someone" }, body: `${marker}\nforged` }];
  const github = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end(JSON.stringify(existing));
    res.statusCode = req.method === "POST" ? 201 : 200;
    res.end("{}");
  });
  const { cli, log } = fakeCli(SERVER_COMMENT(marker));
  try {
    const first = await step("comment", commentEnv(github, cli));
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /comment on pull request 182 was created/);
    // The CLI was asked for the comment of the branch's preview, with the commit, as JSON, in a run
    // that names the branch the way a push of it would.
    assert.equal(readFileSync(log, "utf8").trim(), `preview comment --json --commit ${SHA} event=push ref=preview/api`);
    const post = github.calls.find((c) => c.method === "POST");
    assert.equal(post.url, "/repos/acme/shop/issues/182/comments");
    assert.equal(post.headers.authorization, "Bearer job-token");
    assert.ok(JSON.parse(post.body).body.startsWith(marker));
    // A comment of anyone else that repeats the marker was left alone.
    assert.equal(github.calls.some((c) => c.method === "PATCH"), false);

    existing = [{ id: 5, user: { login: "someone" }, body: `${marker}\nforged` }, { id: 9, user: { login: "github-actions[bot]" }, body: `${marker}\nold` }];
    const second = await step("comment", commentEnv(github, cli));
    assert.match(second.out, /comment on pull request 182 was updated/);
    const patch = github.calls.find((c) => c.method === "PATCH");
    assert.equal(patch.url, "/repos/acme/shop/issues/comments/9");
    assert.equal(github.calls.filter((c) => c.method === "POST").length, 1);
  } finally {
    github.server.close();
  }
});

test("a push finds the open pull requests whose head is the branch and writes the comment on each", async () => {
  const github = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/repos/acme/shop/pulls")) return res.end(JSON.stringify([{ number: 7 }, { number: 8 }]));
    if (req.method === "GET") return res.end("[]");
    res.statusCode = 201;
    res.end("{}");
  });
  const { cli } = fakeCli(SERVER_COMMENT());
  try {
    const r = await step("comment", commentEnv(github, cli, { PR: "", COMMIT: "" }));
    assert.equal(r.code, 0, r.out);
    const listed = new URL(github.calls[0].url, github.url);
    assert.equal(listed.pathname, "/repos/acme/shop/pulls");
    assert.equal(listed.searchParams.get("head"), "acme:preview/api");
    assert.deepEqual(github.calls.filter((c) => c.method === "POST").map((c) => c.url), ["/repos/acme/shop/issues/7/comments", "/repos/acme/shop/issues/8/comments"]);
    // A push of a branch that is no preview branch has no comment to write, and says nothing.
    const nothing = fakeCli({}, 2, JSON.stringify({ error: "x", exit: 2 }));
    const before = github.calls.length;
    const quiet = await step("comment", commentEnv(github, nothing.cli, { PR: "" }));
    assert.equal(quiet.code, 0);
    assert.equal(github.calls.length, before);
    assert.ok(!quiet.out.includes("::warning::"));
  } finally {
    github.server.close();
  }
});

test("a pull request whose branch matches no preview pattern is told so, in one comment of its own", async () => {
  const github = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end("[]");
    res.statusCode = 201;
    res.end("{}");
  });
  const { cli } = fakeCli({}, 2, JSON.stringify({ error: "branch `feature/x` is neither", exit: 2, code: "no_environment" }));
  try {
    const r = await step("comment", commentEnv(github, cli, { BRANCH: "feature/x" }));
    assert.equal(r.code, 0, r.out);
    const post = github.calls.find((c) => c.method === "POST");
    assert.equal(post.url, "/repos/acme/shop/issues/182/comments");
    assert.match(JSON.parse(post.body).body, /^<!-- rewindkey-preview:none -->\nThis branch matches no preview pattern, so it has no preview\./);
  } finally {
    github.server.close();
  }
});

test("a comment that cannot be read, is not in the server's form, or is refused by GitHub is a warning and never a failed job", async () => {
  const github = await listen((req, res) => {
    res.statusCode = req.method === "GET" ? 200 : 403;
    res.end(req.method === "GET" ? "[]" : "{}");
  });
  try {
    const refused = await step("comment", commentEnv(github, fakeCli(SERVER_COMMENT()).cli));
    assert.equal(refused.code, 0);
    assert.match(refused.out, /::warning::the preview's comment was not written \(GitHub did not write the comment \(403\)\)/);
    const unread = await step("comment", commentEnv(github, fakeCli({}, 1).cli));
    assert.equal(unread.code, 0);
    assert.match(unread.out, /::warning::the preview's comment could not be read/);
    // A body that does not start with its marker could never be found again: it is not posted.
    const odd = await step("comment", commentEnv(github, fakeCli({ comment: { marker: "<!-- m -->", body: "no marker first" } }).cli));
    assert.equal(odd.code, 0);
    assert.match(odd.out, /::warning::/);
    assert.equal(github.calls.filter((c) => c.method === "POST").length, 1, "only the first made an attempt to write");
    // No branch, no comment.
    assert.equal((await step("comment", commentEnv(github, "unused", { BRANCH: "a b" }))).code, 1);
  } finally {
    github.server.close();
  }
});

test("the status of a branch deploy names the branch", async () => {
  const github = await listen((req, res) => {
    res.statusCode = 201;
    res.end("{}");
  });
  try {
    await step("status", { GITHUB_API_URL: github.url, GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: "a".repeat(40), GITHUB_TOKEN: "t", GITHUB_RUN_ID: "1", DEPLOY_OUTCOME: "success", MODE: "deploy", BRANCH: "preview/api" });
    assert.equal(JSON.parse(github.calls[0].body).description, "Deployed branch preview/api");
  } finally {
    github.server.close();
  }
});

test("the status links to the address the deploy serves from, never to anything but a plain https address, and a failure links to the run", async () => {
  const github = await listen((req, res) => {
    res.statusCode = 201;
    res.end("{}");
  });
  const send = async (more) => {
    await step("status", { GITHUB_API_URL: github.url, GITHUB_REPOSITORY: "acme/shop", GITHUB_SHA: "a".repeat(40), GITHUB_TOKEN: "t", GITHUB_RUN_ID: "9", DEPLOY_OUTCOME: "success", MODE: "deploy", BRANCH: "preview/take-x", ...more });
    return JSON.parse(github.calls.at(-1).body).target_url;
  };
  try {
    assert.equal(await send({ TARGET_URL: "https://shop-take-x.rewindkey.app" }), "https://shop-take-x.rewindkey.app/");
    const run = "https://github.com/acme/shop/actions/runs/9";
    assert.equal(await send({}), run);
    for (const bad of ["http://shop-take-x.rewindkey.app", "https://user:pw@shop-take-x.rewindkey.app", "javascript:alert(1)", "not a url", `https://x.example/${"a".repeat(2100)}`]) {
      assert.equal(await send({ TARGET_URL: bad }), run, bad);
    }
    assert.equal(await send({ TARGET_URL: "https://shop-take-x.rewindkey.app", DEPLOY_OUTCOME: "failure" }), run);
    assert.equal(await send({ TARGET_URL: "https://shop-take-x.rewindkey.app", NO_ENVIRONMENT: "true" }), run);
  } finally {
    github.server.close();
  }
});

test("a deploy that succeeded hands its address on as a step output, and shows the answer in the log", async () => {
  const answer = { deployment: "shop-take-x", response: { preview: { name: "take-x", url: "https://shop-take-x.rewindkey.app" } } };
  const { cli } = fakeCli(answer);
  const r = await step("deploy", { MODE: "deploy", BRANCH: "preview/take-x", REWINDKEY_CLI: cli });
  assert.equal(r.code, 0);
  assert.match(r.output, /^url=https:\/\/shop-take-x\.rewindkey\.app\/$/m);
  assert.match(r.out, /shop-take-x/);
  // A Production deploy has no preview, a failed one has no address worth linking, and an address
  // that is not https is never an output.
  const production = fakeCli({ deployment: "shop", response: { deployNumber: 3 } });
  assert.doesNotMatch((await step("deploy", { MODE: "deploy", BRANCH: "main", REWINDKEY_CLI: production.cli })).output, /url=/);
  const failing = fakeCli(answer, 3);
  const failed = await step("deploy", { MODE: "deploy", BRANCH: "preview/take-x", REWINDKEY_CLI: failing.cli });
  assert.equal(failed.code, 3);
  assert.doesNotMatch(failed.output, /url=/);
  const plain = fakeCli({ response: { preview: { url: "http://shop-take-x.rewindkey.app" } } });
  assert.doesNotMatch((await step("deploy", { MODE: "deploy", BRANCH: "preview/take-x", REWINDKEY_CLI: plain.cli })).output, /url=/);
});

test("a pull request whose run got no preview key is told so with no command run; a push writes nothing", async () => {
  const github = await listen((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET") return res.end("[]");
    res.statusCode = 201;
    res.end("{}");
  });
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const marker = join(dir, "ran");
  const cli = join(dir, "rewindkey");
  writeFileSync(cli, `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
  try {
    const r = await step("comment", commentEnv(github, cli, { BRANCH: "feature/x", NO_PREVIEW_KEY: "true" }));
    assert.equal(r.code, 0, r.out);
    const post = github.calls.find((c) => c.method === "POST");
    assert.match(JSON.parse(post.body).body, /This branch matches no preview pattern, so it has no preview\./);
    assert.equal(existsSync(marker), false);
    const calls = github.calls.length;
    const push = await step("comment", commentEnv(github, cli, { BRANCH: "feature/x", NO_PREVIEW_KEY: "true", PR: "" }));
    assert.equal(push.code, 0);
    assert.equal(github.calls.length, calls);
  } finally {
    github.server.close();
  }
});
