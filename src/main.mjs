#!/usr/bin/env node
// The steps of rewindkey/deploy-action that are not a shell line: guard, exchange, deploy, comment, status; and summary, which the check action uses.
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { guard, Refusal } from "./guard.mjs";
import { exchange } from "./exchange.mjs";
import { addressOf, statusBody } from "./status.mjs";
import { summary } from "./summary.mjs";
import { commentOf, noPreview, openPullRequests, upsertComment } from "./comment.mjs";

const env = process.env;

/**
 * The variables with which a child could ask GitHub for an identity token: the CLI never needs
 * them (the exchange step is the only one that does), so no child of this action gets them.
 */
const IDENTITY_TOKEN_VARIABLES = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"];

function withoutIdentityToken(environment) {
  const kept = { ...environment };
  for (const name of IDENTITY_TOKEN_VARIABLES) delete kept[name];
  return kept;
}

const mask = (value) => console.log(`::add-mask::${value}`);

function output(name, value) {
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

/** What a branch name may be, before it is handed to the CLI's environment: no space, bounded. */
const BRANCH = /^[^\s]{1,200}$/;

/**
 * The arguments of the CLI for the run's mode, or null when the mode runs nothing. The CLI maps the
 * branch itself (the production branch, a preview's, or none), so a push is just `deploy`.
 */
function deployArgs(env) {
  switch (env.MODE) {
    case "deploy":
      return BRANCH.test(env.BRANCH ?? "") ? ["deploy", "--json"] : null;
    case "preview-end":
      return BRANCH.test(env.BRANCH ?? "") ? ["preview", "end", "--yes", "--json"] : null;
    default:
      return null;
  }
}

/**
 * The environment of a run that acts for [branch] whatever event it runs on: the CLI reads the
 * branch of a pipeline from a push, so a run of another event (a pull request, a deleted branch)
 * names the branch the way a push of it would.
 */
function asPushOf(branch) {
  return { ...env, GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: branch };
}

/** Runs the CLI; with [capture] its standard output is returned too, and its standard error always is. */
function cli(args, { capture = false, environment = env } = {}) {
  // Started by the absolute path the action fixed before any install script ran, never found
  // through PATH, which a dependency's install script can have changed (finding WF-F8).
  const program = env.REWINDKEY_CLI ?? "";
  if (!isAbsolute(program)) throw new Refusal("the rewindkey command is not given by an absolute path");
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ["ignore", capture ? "pipe" : "inherit", "pipe"], env: withoutIdentityToken(environment) });
    let out = "";
    let err = "";
    child.stdout?.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => {
      err += c;
      process.stderr.write(c);
    });
    child.on("error", () => resolve({ code: 127, out, err }));
    child.on("exit", (code) => resolve({ code: code ?? 1, out, err }));
  });
}

/** True when the CLI's JSON error on standard error carries [code]. */
function refusedWith(err, code) {
  return err
    .split("\n")
    .some((line) => {
      try {
        return JSON.parse(line)?.code === code;
      } catch {
        return false;
      }
    });
}

async function run(step) {
  switch (step) {
    case "guard": {
      const verdict = guard(env);
      output("mode", verdict.mode);
      output("branch", verdict.branch ?? "");
      output("pr", verdict.pr ?? "");
      output("commit", verdict.commit ?? "");
      if (verdict.notice) console.log(`::notice::${verdict.notice}`);
      return 0;
    }
    case "exchange": {
      const { key, sentence } = await exchange(env, fetch, mask);
      if (key === null) {
        // The server says this run has no preview (a branch of no pattern, a refused name): the
        // later steps deploy nothing, and a pull request's comment says so.
        output("nokey", "true");
        console.log(`::notice::${sentence || "this branch has no preview"}`);
        return 0;
      }
      // The key is a masked step output that action.yml gives to the deploy and comment steps only.
      // It is never written to GITHUB_ENV: that would put it in the environment of every later
      // step of the job (finding WF-F1). exchange() has already checked it has no line break.
      output("key", key);
      return 0;
    }
    case "deploy": {
      const args = deployArgs(env);
      if (!args) throw new Refusal("nothing to deploy for this run");
      // A deleted branch is named the way a push of it would be: the run is of the default branch.
      // A deploy's answer is read for the address it serves from, which the status links to; it is
      // still shown in the job's log as the command wrote it.
      const deploying = env.MODE === "deploy";
      const ran = await cli(args, { capture: deploying, environment: env.MODE === "preview-end" ? asPushOf(env.BRANCH) : env });
      if (deploying) {
        process.stdout.write(ran.out);
        const address = ran.code === 0 ? addressOf(ran.out) : null;
        if (address) output("url", address);
      }
      // A branch that maps to no environment is not a failure: the push simply deploys nothing.
      if (ran.code === 2 && refusedWith(ran.err, "no_environment")) {
        console.log(`::notice::branch ${env.BRANCH} maps to no environment, so nothing was deployed`);
        // The status step says so too, so a successful run is never read as a deploy (finding WF-F7).
        output("noenvironment", "true");
        return 0;
      }
      // A deleted branch with no preview, or one that is not a preview branch, has nothing to end.
      if (ran.code === 2 && env.MODE === "preview-end") {
        console.log(`::notice::branch ${env.BRANCH} has no preview to end`);
        return 0;
      }
      return ran.code;
    }
    case "comment": {
      // The server writes the comment; this only carries it to the pull requests of the branch. A
      // comment that cannot be written is a warning, never a failed deploy.
      const branch = env.BRANCH ?? "";
      if (!BRANCH.test(branch)) throw new Refusal("no branch to comment for");
      const args = ["preview", "comment", "--json"];
      if (/^[0-9a-f]{7,64}$/i.test(env.COMMIT ?? "")) args.push("--commit", env.COMMIT);
      // With no key the server already said there is no preview: no command to run, only the note.
      const printed = env.NO_PREVIEW_KEY === "true" ? { code: 2, out: "", err: "" } : await cli(args, { capture: true, environment: asPushOf(branch) });
      let found;
      if (env.NO_PREVIEW_KEY === "true") {
        if (!/^[1-9][0-9]{0,8}$/.test(env.PR ?? "")) return 0;
        found = noPreview();
      } else if (printed.code === 0) {
        try {
          found = commentOf(JSON.parse(printed.out));
        } catch (e) {
          console.log(`::warning::the preview's comment was not written (${e instanceof Error ? e.message : "failed"})`);
          return 0;
        }
      } else if (printed.code === 2 && !/^[1-9][0-9]{0,8}$/.test(env.PR ?? "")) {
        // A push of a branch that is not a preview branch has no preview to comment for.
        return 0;
      } else if (printed.code === 2 && refusedWith(printed.err, "no_environment")) {
        found = noPreview();
      } else {
        console.log("::warning::the preview's comment could not be read, so none was written");
        return 0;
      }
      try {
        const api = env.GITHUB_API_URL ?? "https://api.github.com";
        // A pull request run knows its number; a push finds the open pull requests of its branch.
        const numbers = /^[1-9][0-9]{0,8}$/.test(env.PR ?? "")
          ? [env.PR]
          : await openPullRequests({ api, repository: env.GITHUB_REPOSITORY, branch, token: env.GITHUB_TOKEN });
        for (const number of numbers) {
          const done = await upsertComment({ api, repository: env.GITHUB_REPOSITORY, number, token: env.GITHUB_TOKEN, ...found });
          console.log(`the preview's comment on pull request ${number} was ${done}`);
        }
      } catch (e) {
        console.log(`::warning::the preview's comment was not written (${e instanceof Error ? e.message : "failed"})`);
      }
      return 0;
    }
    case "summary": {
      // The check action's job summary: one line per step that ran.
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary(env));
      return 0;
    }
    case "status": {
      const body = statusBody(env);
      const url = `${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/statuses/${env.GITHUB_SHA}`;
      const r = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      // A status that could not be written must not turn a good deploy into a failed job.
      if (!r.ok) console.log(`::warning::the commit status was not written (${r.status})`);
      return 0;
    }
    default:
      throw new Refusal(`unknown step ${step}`);
  }
}

run(process.argv[2]).then(
  (code) => process.exit(code),
  (error) => {
    console.log(`::error::${error instanceof Refusal ? error.message : "the step failed"}`);
    process.exit(1);
  },
);
