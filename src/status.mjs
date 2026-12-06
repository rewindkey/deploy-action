// The commit status "Rewindkey preview", written with the job's own GITHUB_TOKEN.

/**
 * An address the status may link to: https, no credentials, bounded. The status shows it as a link
 * on the commit, so nothing else is taken, whoever said it.
 */
export function linkable(url) {
  if (typeof url !== "string" || url.length > 2048) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * The address the deploy says it serves from: `response.preview.url` of the CLI's `--json` answer,
 * which is the server's own; null when the answer has none (a Production deploy, or output that is
 * not the answer).
 */
export function addressOf(stdout) {
  try {
    return linkable(JSON.parse(stdout)?.response?.preview?.url);
  } catch {
    return null;
  }
}

export function statusBody(env) {
  const ok = env.DEPLOY_OUTCOME === "success";
  const run = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  if (ok && env.NO_ENVIRONMENT === "true") {
    return {
      state: "success",
      context: "Rewindkey preview",
      description: `Nothing deployed: ${env.BRANCH ? `branch ${env.BRANCH}` : "the branch"} maps to no environment`.slice(0, 140),
      target_url: run,
    };
  }
  const take = env.MODE === "deploy" && env.BRANCH ? `branch ${env.BRANCH}` : "the app";
  return {
    state: ok ? "success" : "failure",
    context: "Rewindkey preview",
    description: (ok ? `Deployed ${take}` : `The deploy of ${take} failed`).slice(0, 140),
    // A deploy that succeeded links to what it deployed when the server said where; the run is the
    // fallback and the only target of a failure.
    target_url: (ok && linkable(env.TARGET_URL)) || run,
  };
}
