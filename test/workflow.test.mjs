// WorkflowActionsTest: what the two composite actions (action.yml, check/action.yml) do about the
// deploy key and GitHub's identity token (finding WF-F1), their pinned references (WF-F2), the
// check action's steps, and the guard's handling of a run on demand and of the repair branch.
// The YAML is read with a reader of exactly this repository's shape (no dependency), and the
// steps' shell lines are run for real against stub tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const main = join(root, "src", "main.mjs");

/** The steps of a composite action: each `- ` item under `steps:`, with its keys and `env` map. */
function stepsOf(file) {
  const lines = readFileSync(join(root, file), "utf8").split("\n");
  const from = lines.findIndex((l) => l === "  steps:");
  assert.ok(from > 0, `${file} has no steps`);
  const steps = [];
  let current = null;
  let block = null; // the key of a `|` block being read
  for (const line of lines.slice(from + 1)) {
    if (/^\s*#/.test(line) || line.trim() === "") continue;
    const item = /^ {4}- (.*)$/.exec(line);
    if (item) {
      current = { env: {}, with: {} };
      steps.push(current);
      block = null;
      readKey(current, item[1]);
      continue;
    }
    if (block && /^ {8}\S/.test(line)) {
      current[block] += `${line.slice(8)}\n`;
      continue;
    }
    block = null;
    const nested = /^ {8}([A-Za-z0-9_-]+): ?(.*)$/.exec(line);
    if (nested && current.parent) {
      current[current.parent][nested[1]] = unquote(nested[2]);
      continue;
    }
    const key = /^ {6}(.*)$/.exec(line);
    assert.ok(key, `unexpected line in ${file}: ${line}`);
    block = readKey(current, key[1]);
  }
  return steps;
}

function readKey(step, text) {
  const m = /^([A-Za-z0-9_-]+): ?(.*)$/.exec(text);
  assert.ok(m, `not a key: ${text}`);
  const [, key, value] = m;
  step.parent = null;
  if (key === "env" || key === "with") {
    step.parent = key;
    return null;
  }
  if (value === "|") {
    step[key] = "";
    return key;
  }
  step[key] = unquote(value.replace(/\s+#\s.*$/, ""));
  return null;
}

const unquote = (v) => v.replace(/\s+#\s.*$/, "").replace(/^"(.*)"$/, "$1");

const identity = { ACTIONS_ID_TOKEN_REQUEST_URL: "https://actions.example/token", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-secret" };

/** A directory of stub tools, each of which writes the variables it sees and its arguments to a log. */
function stubTools(names, { failing = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tools-"));
  const log = join(dir, "log");
  writeFileSync(log, "");
  for (const name of names) {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!/bin/sh\necho "${name} $* | url=$ACTIONS_ID_TOKEN_REQUEST_URL token=$ACTIONS_ID_TOKEN_REQUEST_TOKEN key=$REWINDKEY_TOKEN" >> "${log}"\n${failing.includes(name) ? "exit 1" : "exit 0"}\n`,
    );
    chmodSync(path, 0o755);
  }
  return { dir, log };
}

/** Runs a step's shell line the way the runner would: `bash -e` with the job's environment. */
function runStep(step, { tools, extra = {}, cwd }) {
  return spawnSync("bash", ["-e", "-c", step.run], {
    cwd,
    env: { PATH: `${tools.dir}:${process.env.PATH}`, GITHUB_ACTION_PATH: join(root, "check"), ...identity, ...extra },
    encoding: "utf8",
  });
}

const PINNED = /^actions\/setup-node@[0-9a-f]{40}$/;

test("actions/setup-node is pinned by commit in both actions (WF-F2)", () => {
  for (const file of ["action.yml", "check/action.yml"]) {
    const used = stepsOf(file).filter((s) => s.uses);
    assert.ok(used.length > 0, file);
    for (const s of used) assert.match(s.uses, PINNED, `${file}: ${s.uses}`);
  }
});

test("the deploy action installs everything before it exchanges, and no install step is given the identity-token variables", () => {
  const steps = stepsOf("action.yml");
  const exchange = steps.findIndex((s) => s.id === "exchange");
  assert.ok(exchange > 0);
  const installs = steps.map((s, i) => [s, i]).filter(([s]) => s.run && /\b(npm|rustup)\b|install-cli\.sh/.test(s.run));
  assert.ok(installs.length >= 4, "the CLI install, npm ci, npm install and rustup");
  const tools = stubTools(["npm", "rustup"]);
  const actionPath = mkdtempSync(join(tmpdir(), "action-path-"));
  mkdirSync(join(actionPath, "scripts"));
  const log = join(actionPath, "cli-log");
  writeFileSync(join(actionPath, "scripts", "install-cli.sh"), `#!/bin/sh\necho "install-cli | url=$ACTIONS_ID_TOKEN_REQUEST_URL token=$ACTIONS_ID_TOKEN_REQUEST_TOKEN key=$REWINDKEY_TOKEN" >> "${log}"\n`);
  for (const [step, index] of installs) {
    assert.ok(index < exchange, `${step.run} runs before the exchange`);
    const r = runStep(step, { tools, extra: { GITHUB_ACTION_PATH: actionPath } });
    assert.equal(r.status, 0, r.stderr);
  }
  const seen = readFileSync(tools.log, "utf8") + readFileSync(log, "utf8");
  assert.match(seen, /npm ci \|/);
  assert.match(seen, /rustup target add wasm32-wasip1 \|/);
  assert.match(seen, /install-cli \|/);
  assert.ok(!seen.includes("actions.example"), seen);
  assert.ok(!seen.includes("request-secret"), seen);
  // the guard and the exchange are the platform's own code and the only steps before the installs
  // that are not installs
  assert.deepEqual(steps.slice(0, exchange).filter((s) => !installs.some(([i]) => i === s)).map((s) => s.id ?? s.uses), ["guard", steps[1].uses]);
});

test("the key is handed to the deploy and comment steps only, as a step output, and never through GITHUB_ENV", () => {
  const steps = stepsOf("action.yml");
  const holders = steps.filter((s) => Object.keys(s.env).includes("REWINDKEY_TOKEN"));
  assert.equal(holders.length, 2);
  assert.deepEqual(
    holders.map((s) => s.id ?? s.run.split(" ").pop()),
    ["deploy", "comment"],
  );
  for (const s of holders) assert.equal(s.env.REWINDKEY_TOKEN, "${{ steps.exchange.outputs.key }}");
  // nothing that installs or builds reads it, and no source writes it to the environment file
  const exchange = steps.findIndex((s) => s.id === "exchange");
  for (const s of steps.slice(0, exchange)) assert.ok(!JSON.stringify(s).includes("REWINDKEY_TOKEN"), JSON.stringify(s));
  const sources = ["main.mjs", "exchange.mjs"].map((f) => readFileSync(join(root, "src", f), "utf8")).join("\n");
  assert.ok(!/GITHUB_ENV/.test(sources.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), "no code appends to GITHUB_ENV");
  assert.ok(!readFileSync(join(root, "action.yml"), "utf8").replace(/^\s*#.*$/gm, "").includes("GITHUB_ENV"));
});

test("the CLI the deploy and comment steps start never gets the identity-token variables", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const cli = join(dir, "rewindkey");
  const log = join(dir, "log");
  writeFileSync(cli, `#!/bin/sh\necho "url=$ACTIONS_ID_TOKEN_REQUEST_URL token=$ACTIONS_ID_TOKEN_REQUEST_TOKEN key=$REWINDKEY_TOKEN" >> "${log}"\necho '{}'\n`, { mode: 0o755 });
  const run = (name, env) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [main, name], { env: { PATH: process.env.PATH, REWINDKEY_CLI: cli, REWINDKEY_TOKEN: "key-secret", GITHUB_REPOSITORY: "acme/shop", GITHUB_API_URL: "http://127.0.0.1:1", ...identity, ...env } });
      child.on("exit", resolve);
    });
  await run("deploy", { MODE: "deploy", BRANCH: "main" });
  await run("deploy", { MODE: "preview-end", BRANCH: "preview/x" });
  await run("comment", { BRANCH: "preview/x", PR: "3", GITHUB_TOKEN: "t" });
  const seen = readFileSync(log, "utf8").trim().split("\n");
  assert.equal(seen.length, 3);
  for (const line of seen) assert.equal(line, "url= token= key=key-secret");
});

test("the check action: fixed step names, no key and no identity token, nothing deployed", () => {
  const text = readFileSync(join(root, "check", "action.yml"), "utf8");
  for (const word of ["id-token", "exchange", "REWINDKEY_TOKEN", "GITHUB_ENV", "rewindkey deploy"]) {
    assert.ok(!text.replace(/^\s*#.*$/gm, "").includes(word), word);
  }
  const names = stepsOf("check/action.yml").map((s) => s.name).filter(Boolean);
  assert.deepEqual(names, ["install", "install", "install rewindkey", "typecheck", "build", "test", "cargo check", "cargo test"]);
  const steps = stepsOf("check/action.yml");
  const order = ["typecheck", "build", "test"].map((n) => steps.findIndex((s) => s.name === n));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  // every step that runs the project's code runs without the identity-token variables
  for (const s of steps.filter((s) => s.run && s.name && s.name !== "summary")) {
    for (const line of s.run.trim().split("\n").filter((l) => /\b(npm|cargo|rustup|install-cli)\b/.test(l) && !/^(locked=|if )/.test(l))) {
      assert.match(line, /^env -u ACTIONS_ID_TOKEN_REQUEST_URL -u ACTIONS_ID_TOKEN_REQUEST_TOKEN /, line);
    }
  }
});

/** A project with these scripts, and an npm that is the real one: `--if-present` is npm's rule. */
function project(scripts) {
  const dir = mkdtempSync(join(tmpdir(), "project-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", version: "1.0.0", scripts }));
  return dir;
}

const checkStep = (name) => stepsOf("check/action.yml").find((s) => s.name === name);

test("the check's scripts: a missing script passes, a failing one fails its own step, a passing one passes", () => {
  const tools = { dir: "/nonexistent" };
  const passing = project({ typecheck: "node -e \"process.exit(0)\"", test: "node -e \"process.exit(0)\"" });
  for (const name of ["typecheck", "build", "test"]) {
    assert.equal(runStep(checkStep(name), { tools, cwd: passing }).status, 0, `${name} (build is absent)`);
  }
  const failing = project({ typecheck: "node -e \"process.exit(0)\"", test: "node -e \"console.log('not ok 1 - spaces'); process.exit(1)\"" });
  assert.equal(runStep(checkStep("typecheck"), { tools, cwd: failing }).status, 0);
  assert.equal(runStep(checkStep("build"), { tools, cwd: failing }).status, 0);
  const red = runStep(checkStep("test"), { tools, cwd: failing });
  assert.notEqual(red.status, 0);
  assert.match(red.stdout, /not ok 1 - spaces/);
  // a script that sees its environment sees neither a key nor an identity token
  const probe = project({ test: "node -e \"process.exit(process.env.ACTIONS_ID_TOKEN_REQUEST_URL || process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN ? 1 : 0)\"" });
  assert.equal(runStep(checkStep("test"), { tools, cwd: probe }).status, 0);
});

test("the check's Rust steps: cargo check for wasm32-wasip1 over all targets, then cargo test on the host, locked when there is a lockfile", () => {
  const tools = stubTools(["rustup", "cargo"]);
  const withLock = mkdtempSync(join(tmpdir(), "rust-"));
  writeFileSync(join(withLock, "Cargo.lock"), "");
  const without = mkdtempSync(join(tmpdir(), "rust-"));
  for (const [cwd, locked] of [[withLock, " --locked"], [without, ""]]) {
    writeFileSync(tools.log, "");
    assert.equal(runStep(checkStep("cargo check"), { tools, cwd }).status, 0);
    assert.equal(runStep(checkStep("cargo test"), { tools, cwd }).status, 0);
    const lines = readFileSync(tools.log, "utf8").trim().split("\n").map((l) => l.split(" | ")[0]);
    assert.deepEqual(lines, ["rustup target add wasm32-wasip1", `cargo check --target wasm32-wasip1 --all-targets${locked}`, `cargo test${locked}`]);
  }
  const failing = stubTools(["rustup", "cargo"], { failing: ["cargo"] });
  assert.notEqual(runStep(checkStep("cargo test"), { tools: failing, cwd: without }).status, 0);
});

test("the check's summary names each step that ran and none that was skipped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "summary-"));
  const file = join(dir, "summary.md");
  writeFileSync(file, "");
  await new Promise((resolve) => {
    const child = spawn(process.execPath, [main, "summary"], { env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: file, INSTALL: "success", INSTALL_WITHOUT_LOCKFILE: "skipped", TYPECHECK: "success", BUILD: "skipped", TEST: "failure", CARGO_CHECK: "", CARGO_TEST: "skipped" } });
    child.on("exit", resolve);
  });
  assert.equal(readFileSync(file, "utf8"), "## Rewindkey check\n\n- install: passed\n- typecheck: passed\n- test: failed\n");
});

function step(name, env) {
  const dir = mkdtempSync(join(tmpdir(), "action-"));
  const files = { GITHUB_OUTPUT: join(dir, "out") };
  writeFileSync(files.GITHUB_OUTPUT, "");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [main, name], { env: { PATH: process.env.PATH, ...files, ...env } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("exit", (code) => resolve({ code, out, output: readFileSync(files.GITHUB_OUTPUT, "utf8"), dir }));
  });
}

function eventFile(dir, payload) {
  const path = join(dir, "event.json");
  writeFileSync(path, JSON.stringify(payload));
  return path;
}

const base = { GITHUB_REPOSITORY: "acme/shop" };

test("a run on demand of a branch is a deploy of its ref; a tag, or the setup and repair branches, deploy nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const e = eventFile(dir, {});
  for (const [ref, branch] of [["refs/heads/preview/take-search", "preview/take-search"], ["refs/heads/main", "main"]]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: ref, GITHUB_EVENT_PATH: e });
    assert.equal(r.output, `mode=deploy\nbranch=${branch}\npr=\ncommit=\n`, ref);
  }
  const tag = await step("guard", { ...base, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/tags/v1", GITHUB_EVENT_PATH: e });
  assert.match(tag.output, /mode=skipped/);
  for (const branch of ["rewindkey/setup", "rewindkey/repair"]) {
    for (const event of ["push", "workflow_dispatch"]) {
      const r = await step("guard", { ...base, GITHUB_EVENT_NAME: event, GITHUB_REF: `refs/heads/${branch}`, GITHUB_EVENT_PATH: e });
      assert.match(r.output, /mode=skipped/, `${event} ${branch}`);
      assert.match(r.out, /::notice::/, `${event} ${branch}`);
    }
  }
  const other = await step("guard", { ...base, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/rewindkey/repair-2", GITHUB_EVENT_PATH: e });
  assert.match(other.output, /mode=deploy/);
});

test("the repair branch's pull request and its deletion deploy and comment on nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ev-"));
  const pull = (action) => eventFile(dir, { action, pull_request: { head: { repo: { full_name: "acme/shop" }, ref: "rewindkey/repair", sha: "a".repeat(40) } } });
  for (const action of ["opened", "reopened", "ready_for_review"]) {
    const r = await step("guard", { ...base, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/7/merge", GITHUB_EVENT_PATH: pull(action) });
    assert.match(r.output, /mode=skipped/, action);
    assert.match(r.out, /::notice::the repair branch rewindkey\/repair/, action);
  }
  const gone = await step("guard", { ...base, GITHUB_EVENT_NAME: "delete", GITHUB_REF: "refs/heads/main", GITHUB_EVENT_PATH: eventFile(dir, { ref: "rewindkey/repair", ref_type: "branch" }) });
  assert.match(gone.output, /mode=skipped/);
});

test("a branch that maps to no environment is reported by the deploy step and the commit status says nothing was deployed (WF-F7)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const cli = join(dir, "rewindkey");
  writeFileSync(cli, `#!/bin/sh\necho '{"error":"x","exit":2,"code":"no_environment"}' >&2\nexit 2\n`, { mode: 0o755 });
  const r = await step("deploy", { MODE: "deploy", BRANCH: "feature/x", REWINDKEY_CLI: cli });
  assert.equal(r.code, 0);
  assert.equal(r.output, "noenvironment=true\n");
  const { statusBody } = await import("../src/status.mjs");
  const body = statusBody({ DEPLOY_OUTCOME: "success", NO_ENVIRONMENT: "true", MODE: "deploy", BRANCH: "feature/x", GITHUB_REPOSITORY: "acme/shop", GITHUB_RUN_ID: "1" });
  assert.equal(body.state, "success");
  assert.match(body.description, /^Nothing deployed: branch feature\/x maps to no environment/);
  assert.match(statusBody({ DEPLOY_OUTCOME: "success", MODE: "deploy", BRANCH: "main", GITHUB_REPOSITORY: "a/b" }).description, /^Deployed branch main/);
});
