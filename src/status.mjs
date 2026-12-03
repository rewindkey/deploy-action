// The commit status "Rewindkey preview", written with the job's own GITHUB_TOKEN.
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
    target_url: run,
  };
}
