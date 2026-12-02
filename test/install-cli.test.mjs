// InstallCliTest: scripts/install-cli.sh against a loopback server that serves a release laid out as
// cli-publish.sh uploads it and signed with a throw-away key (the script under test is a copy with that
// key in place of the real one).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const original = readFileSync(fileURLToPath(new URL("../scripts/install-cli.sh", import.meta.url)), "utf8");
const work = mkdtempSync(join(tmpdir(), "install-cli-"));
let server;
let url;

const targets = { "Linux-x86_64": "x86_64-unknown-linux-musl", "Linux-aarch64": "aarch64-unknown-linux-musl", "Darwin-arm64": "aarch64-apple-darwin", "Darwin-x86_64": "x86_64-apple-darwin" };
const system = `${execFileSync("uname", ["-s"]).toString().trim()}-${execFileSync("uname", ["-m"]).toString().trim()}`;
const target = targets[system];

const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const openssl = (...args) => execFileSync("openssl", args, { stdio: ["ignore", "pipe", "pipe"] });

function keypair(name) {
  const priv = join(work, `${name}.pem`);
  const pub = join(work, `${name}.pub.pem`);
  openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", priv);
  openssl("ec", "-in", priv, "-pubout", "-out", pub);
  return { priv, pub: readFileSync(pub, "utf8").trim() };
}

// One signed version in <work>/www/cli/<version>: the archive of this machine's target, SHA256SUMS, its signature.
function release(version, signer, { binary = `#!/bin/sh\necho "rewindkey ${version}"\n` } = {}) {
  const dir = join(work, "www", "cli", version);
  mkdirSync(dir, { recursive: true });
  const build = join(work, `build-${version}`);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, "rewindkey"), binary);
  chmodSync(join(build, "rewindkey"), 0o755);
  const name = `rewindkey-${version}-${target}.tar.gz`;
  execFileSync("tar", ["-czf", join(dir, name), "-C", build, "rewindkey"]);
  writeFileSync(join(dir, "SHA256SUMS"), `${sha(join(dir, name))}  ${name}\n`);
  sign(version, signer);
  return { dir, name };
}

function sign(version, signer) {
  const dir = join(work, "www", "cli", version);
  openssl("dgst", "-sha256", "-sign", signer, "-out", join(dir, "SHA256SUMS.sig"), join(dir, "SHA256SUMS"));
}

// Asynchronous: the loopback server lives in this process, so a blocking spawn would deadlock on it.
function install(script, version, host = url) {
  const temp = mkdtempSync(join(work, "runner-"));
  const pathFile = join(temp, "github-path");
  writeFileSync(pathFile, "");
  return new Promise((resolve) => {
    const child = spawn("bash", [script], {
      env: { PATH: process.env.PATH, CLI_VERSION: version, REWINDKEY_RELEASE_HOST: host, RUNNER_TEMP: temp, GITHUB_PATH: pathFile },
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("exit", (status) => resolve({ status, temp, pathFile, out }));
  });
}

let good;
let script;

before(async () => {
  assert.ok(target, `no CLI target for ${system}`);
  good = keypair("good");
  const withKey = (key) => original.replace(/# release-constants:begin\n[\s\S]*?# release-constants:end/, `# release-constants:begin\nRELEASE_HOST_DEFAULT='https://dl.example.test'\nRELEASE_KEY='${key}'\n# release-constants:end`);
  script = join(work, "install-cli.sh");
  writeFileSync(script, withKey(good.pub));
  release("9.9.9", good.priv);
  release("9.9.7", good.priv);
  writeFileSync(join(work, "www", "cli", "latest"), "9.9.9\n");
  server = createServer((req, res) => {
    const file = join(work, "www", req.url);
    if (!file.startsWith(join(work, "www")) || !existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  rmSync(work, { recursive: true, force: true });
});

const installed = (r) => join(r.temp, "rewindkey-cli", "unpacked", "rewindkey");

test("a signed release installs: latest resolves from cli/latest and the program runs", async () => {
  const r = await install(script, "latest");
  assert.equal(r.status, 0, r.out);
  assert.equal(execFileSync(installed(r)).toString().trim(), "rewindkey 9.9.9");
  assert.equal(readFileSync(r.pathFile, "utf8").trim(), join(r.temp, "rewindkey-cli", "unpacked"));
});

test("a pinned version installs that version, not the newest", async () => {
  const r = await install(script, "9.9.7");
  assert.equal(r.status, 0, r.out);
  assert.equal(execFileSync(installed(r)).toString().trim(), "rewindkey 9.9.7");
});

test("a version that is not N.N.N is refused before any download", async () => {
  const r = await install(script, "9.9.9/../../x");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /must look like 1\.2\.3/);
});

test("a release signed by another key is refused and nothing is put on the path", async () => {
  const other = keypair("other");
  release("8.0.0", other.priv);
  const r = await install(script, "8.0.0");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /does not match what Rewindkey published \(signature\)/);
  assert.equal(readFileSync(r.pathFile, "utf8"), "");
  assert.equal(existsSync(installed(r)), false);
});

test("an archive changed after signing is refused by its checksum", async () => {
  const { dir, name } = release("8.0.1", good.priv);
  const build = join(work, "tampered");
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, "rewindkey"), "#!/bin/sh\necho evil\n");
  chmodSync(join(build, "rewindkey"), 0o755);
  execFileSync("tar", ["-czf", join(dir, name), "-C", build, "rewindkey"]);
  const r = await install(script, "8.0.1");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /\(checksum\)/);
  assert.equal(existsSync(installed(r)), false);
});

test("a SHA256SUMS without the archive's line, even validly signed, is refused", async () => {
  const { dir } = release("8.0.2", good.priv);
  writeFileSync(join(dir, "SHA256SUMS"), `${"0".repeat(64)}  rewindkey-8.0.2-other-target.tar.gz\n`);
  sign("8.0.2", good.priv);
  const r = await install(script, "8.0.2");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /no checksum for/);
});

test("a tampered SHA256SUMS fails the signature even when it lists the right archive hash", async () => {
  const { dir, name } = release("8.0.3", good.priv);
  writeFileSync(join(dir, "SHA256SUMS"), `${sha(join(dir, name))}  ${name}\n# edited\n`);
  const r = await install(script, "8.0.3");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /\(signature\)/);
});

test("a missing version is a download error, and a plain http host that is not loopback is refused", async () => {
  assert.match((await install(script, "7.7.7")).out, /could not download/);
  const r = await install(script, "9.9.9", "http://dl.example.test");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /must be https/);
});

test("the script's embedded host and key are the repository's release constants", async () => {
  assert.match(original, /RELEASE_HOST_DEFAULT='https:\/\/dl\.rewindkey\.com'/);
  assert.match(original, /-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----/);
});
