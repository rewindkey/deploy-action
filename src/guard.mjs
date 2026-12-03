// Decides what a run is for, and refuses what must never get a key.
import { readFileSync } from "node:fs";

export class Refusal extends Error {}

const BRANCH_REF = /^refs\/heads\/([^\s]{1,200})$/;
const PULL_REF = /^refs\/pull\/([1-9][0-9]{0,8})\/(merge|head)$/;
const COMMIT = /^[0-9a-f]{7,64}$/i;
/** The pull request events that ask for the preview's comment: the push already deployed it. */
const COMMENTING = new Set(["opened", "reopened", "ready_for_review"]);

/**
 * The branch of the set-up pull request (`rewindkey repository setup`): it only adds the workflow
 * and the starter, and the app has no Production before it is merged, so a push of it and the pull
 * request from it have nothing to deploy or to comment on. Skipped green, so the pull request shows
 * no failed check.
 */
const SETUP_BRANCH = "rewindkey/setup";
const SETUP_NOTICE = `the set-up branch ${SETUP_BRANCH} deploys nothing: merge the pull request and the first run from the production branch deploys`;

/**
 * The branch of the repair pull request (`rewindkey app repair`): it only corrects the platform's
 * own files, so like the set-up branch it runs the checks (the workflow's `check` job) and deploys
 * nothing.
 */
const REPAIR_BRANCH = "rewindkey/repair";
const REPAIR_NOTICE = `the repair branch ${REPAIR_BRANCH} deploys nothing: merge the pull request and the next push to the production branch deploys`;

/** The notice for a branch the platform owns and never deploys, or null for any other branch. */
function platformNotice(branch) {
  if (branch === SETUP_BRANCH) return SETUP_NOTICE;
  if (branch === REPAIR_BRANCH) return REPAIR_NOTICE;
  return null;
}

const skipped = (notice) => ({ mode: "skipped", branch: "", pr: "", commit: "", notice });

/**
 * A pull request of this repository: the comment of its head branch's preview. It deploys nothing
 * (the push of the branch did, once) and ends nothing (the preview ends when its branch is
 * deleted). A head in another repository gets nothing (GitHub gives such a run no identity token,
 * and the server's trust would refuse one); the number is the one of the job's own ref.
 */
function pullRequest(env, payload) {
  const head = payload?.pull_request?.head?.repo?.full_name;
  if (!head || head.toLowerCase() !== (env.GITHUB_REPOSITORY ?? "").toLowerCase()) {
    return skipped("a pull request from a fork gets no preview");
  }
  const number = PULL_REF.exec(env.GITHUB_REF ?? "")?.[1];
  if (!number) return skipped(`${env.GITHUB_REF ?? ""} is not the ref of a pull request: nothing to comment on`);
  const action = payload?.action ?? "";
  if (!COMMENTING.has(action)) return skipped(`a pull request ${action || "event"} does not change its preview's comment`);
  const branch = payload?.pull_request?.head?.ref ?? "";
  if (!BRANCH_REF.test(`refs/heads/${branch}`)) return skipped("the pull request's head branch is not a branch name");
  const platform = platformNotice(branch);
  if (platform) return skipped(platform);
  const sha = payload?.pull_request?.head?.sha ?? "";
  return { mode: "comment", branch, pr: number, commit: COMMIT.test(sha) ? sha : "" };
}

/**
 * Returns { mode: "deploy" | "comment" | "preview-end" | "skipped", branch, pr, commit, notice? }.
 * `deploy` is any push to a branch, or a run on demand of one: the command line maps the branch (the production branch, a
 * preview's, or none), so the action holds no copy of that rule. Throws a Refusal for a
 * pull_request_target whose head is not this repository: that event runs with the base
 * repository's authority on code a stranger wrote.
 */
export function guard(env, read = (p) => readFileSync(p, "utf8")) {
  const event = env.GITHUB_EVENT_NAME ?? "";
  const ref = env.GITHUB_REF ?? "";
  const payload = env.GITHUB_EVENT_PATH ? JSON.parse(read(env.GITHUB_EVENT_PATH)) : {};
  if (event === "pull_request_target") {
    const head = payload?.pull_request?.head?.repo?.full_name;
    if (!head || head.toLowerCase() !== (env.GITHUB_REPOSITORY ?? "").toLowerCase()) {
      throw new Refusal(
        "pull_request_target with a head from another repository never gets a key: the code is a stranger's",
      );
    }
  }
  // A run on demand (`workflow_dispatch`) of a branch is a deploy of its `ref`, like a push of it;
  // which environment it may reach is the server's rule (the exchange never gives Production's key
  // to a dispatched run).
  if (event === "push" || event === "workflow_dispatch") {
    const branch = BRANCH_REF.exec(ref)?.[1];
    if (!branch) return skipped(`${ref} is not a branch: nothing to deploy`);
    const platform = platformNotice(branch);
    if (platform) return skipped(platform);
    return { mode: "deploy", branch, pr: "", commit: "" };
  }
  if (event === "delete") {
    // The run is of the default branch's workflow; the deleted branch is in the payload.
    const branch = payload?.ref ?? "";
    if (payload?.ref_type !== "branch" || !BRANCH_REF.test(`refs/heads/${branch}`)) {
      return skipped("only the deletion of a branch ends a preview");
    }
    const platform = platformNotice(branch);
    if (platform) return skipped(platform);
    return { mode: "preview-end", branch, pr: "", commit: "" };
  }
  if (event === "pull_request" || event === "pull_request_target") {
    return pullRequest(env, payload);
  }
  return skipped(`the ${event || "unknown"} event does not deploy`);
}
