// The check action's job summary: one line per step that ran, from the steps' outcomes.
/** The steps in the order they run, with the variable that holds each one's outcome. */
export const CHECK_STEPS = [
  ["install", "INSTALL"],
  ["install", "INSTALL_WITHOUT_LOCKFILE"],
  ["typecheck", "TYPECHECK"],
  ["build", "BUILD"],
  ["test", "TEST"],
  ["cargo check", "CARGO_CHECK"],
  ["cargo test", "CARGO_TEST"],
];

const SIGNS = { success: "passed", failure: "failed", cancelled: "cancelled" };

/** The summary text; a step that was skipped (no such script, no such project) has no line. */
export function summary(env) {
  const lines = [];
  for (const [name, variable] of CHECK_STEPS) {
    const outcome = env[variable];
    if (!outcome || outcome === "skipped") continue;
    lines.push(`- ${name}: ${SIGNS[outcome] ?? outcome}`);
  }
  if (lines.length === 0) lines.push("- nothing to check: no package.json and no Cargo.toml");
  return `## Rewindkey check\n\n${lines.join("\n")}\n`;
}
