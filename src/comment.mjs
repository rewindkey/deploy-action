// The one comment a pull request shows for its preview: the body is the server's
// (`rewindkey preview comment`, which with no name means the branch's preview), this only finds the comment the Action wrote before, by the
// marker line the server puts first, and writes or replaces it with the job's own GITHUB_TOKEN.
// The platform holds no GitHub credential for this.

const MAX_BODY = 60000;
const MAX_PAGES = 10;
/** The user GITHUB_TOKEN writes as: a comment of anyone else that repeats the marker is not ours. */
const AUTHOR = "github-actions[bot]";

/**
 * Reads the server's answer to `rewindkey preview comment --json`: `{comment: {marker, body}}`.
 * The marker must be the body's first line, or nothing could ever find the comment again.
 */
export function commentOf(answer) {
  const marker = answer?.comment?.marker;
  const body = answer?.comment?.body;
  if (typeof marker !== "string" || typeof body !== "string" || !marker || !body.startsWith(marker)) {
    throw new Error("the server's comment is not in the expected form");
  }
  if (body.length > MAX_BODY) throw new Error("the server's comment is too long to post");
  return { marker, body };
}

/** The comment of a branch that matches no preview pattern: it has no preview, and says so. */
export function noPreview() {
  const marker = "<!-- rewindkey-preview:none -->";
  return { marker, body: `${marker}\nThis branch matches no preview pattern, so it has no preview.\n` };
}

/** The numbers of the open pull requests whose head is [branch] of this repository. */
export async function openPullRequests({ api, repository, branch, token }, fetchFn = fetch) {
  const owner = repository.split("/")[0];
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const url = `${api.replace(/\/+$/, "")}/repos/${repository}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`;
  const r = await fetchFn(url, { headers });
  if (!r.ok) throw new Error(`GitHub did not list the pull requests (${r.status})`);
  const pulls = await r.json();
  if (!Array.isArray(pulls)) throw new Error("GitHub's list of pull requests is not in the expected form");
  return pulls.map((p) => p?.number).filter((n) => Number.isInteger(n) && n > 0).map(String);
}

/** Writes [body] as the pull request's comment, replacing the one with [marker]; returns "created" or "updated". */
export async function upsertComment({ api, repository, number, token, marker, body }, fetchFn = fetch) {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "Content-Type": "application/json" };
  const root = `${api.replace(/\/+$/, "")}/repos/${repository}/issues`;
  let found = null;
  for (let page = 1; page <= MAX_PAGES && !found; page++) {
    const r = await fetchFn(`${root}/${number}/comments?per_page=100&page=${page}`, { headers });
    if (!r.ok) throw new Error(`GitHub did not list the comments (${r.status})`);
    const comments = await r.json();
    if (!Array.isArray(comments)) throw new Error("GitHub's list of comments is not in the expected form");
    found = comments.find((c) => c?.user?.login === AUTHOR && typeof c.body === "string" && c.body.startsWith(marker)) ?? null;
    if (comments.length < 100) break;
  }
  const write = found
    ? await fetchFn(`${root}/comments/${found.id}`, { method: "PATCH", headers, body: JSON.stringify({ body }) })
    : await fetchFn(`${root}/${number}/comments`, { method: "POST", headers, body: JSON.stringify({ body }) });
  if (!write.ok) throw new Error(`GitHub did not write the comment (${write.status})`);
  return found ? "updated" : "created";
}
