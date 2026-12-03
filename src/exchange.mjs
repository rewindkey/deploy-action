// Exchanges GitHub's identity token for a short-lived Rewindkey key (grant "federate"). No stored secret: the key is returned to
// main.mjs, which writes it as a masked step output for the deploy steps only, and both tokens are masked before they are used.
import { Refusal } from "./guard.mjs";

const TOKEN = /^[A-Za-z0-9._~+/=-]{8,4096}$/;

export function audience(server, team) {
  return `${server.replace(/\/+$/, "")}/teams/${team}`;
}

/** https for any server; plain http only for this machine (the tests' stub). */
export function checkServer(server) {
  const url = new URL(server);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Refusal("the Rewindkey server address must be https");
  }
  return url;
}

/**
 * GitHub's token service on github.com: a host under actions.githubusercontent.com. Strict by
 * design (finding WF-F8): the request token is sent only there. A GitHub Enterprise Server host is
 * not on the list, so the exchange refuses it; supporting one needs its pipelines host named here.
 */
const TOKEN_SERVICE_HOST = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+actions\.githubusercontent\.com$/;

/** The request URL parsed and checked: https (plain http only for this machine, the tests' stub), no credentials, no other port, GitHub's token service. */
export function checkTokenServiceUrl(requestUrl) {
  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    throw new Refusal("the identity token request address is not a web address");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && loopback) return url;
  if (url.protocol !== "https:" || url.username || url.password || url.port || !TOKEN_SERVICE_HOST.test(url.hostname)) {
    throw new Refusal("the identity token request address is not GitHub's token service, so no token was requested");
  }
  return url;
}

const DEPLOYMENT = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The app the repository deploys, named by its Production deployment: the action's `app` input.
 * The server needs it to name the one deployment a preview key reaches (`<app>-<name>`), checks
 * that it is the team's, and takes the branch from the identity token, never from here.
 */
export function appName(env) {
  const given = (env.REWINDKEY_APP ?? "").trim();
  return DEPLOYMENT.test(given) ? given : null;
}

/** What the person should do about a refusal the server names by code. */
const ADVICE = {
  app_refused: "the `app` input must be the Production deployment of an app this repository's trust was made for",
  environments_unreadable: "this is temporary: run the workflow again",
};

/**
 * Exchanges GitHub's identity token for a key. Returns `{ key }`, or `{ key: null, sentence }` when
 * the server says this run has no preview (`403 no_preview_key`): that is not a failure of the job,
 * because a push of a branch that maps to no environment deploys nothing.
 */
export async function exchange(env, fetchFn, mask) {
  const server = env.REWINDKEY_SERVER ?? "";
  const team = env.REWINDKEY_TEAM ?? "";
  checkServer(server);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(team)) throw new Refusal("the team is not a team id");
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new Refusal("the job has no identity token: the workflow needs `permissions: id-token: write`");
  }
  checkTokenServiceUrl(requestUrl);
  mask(requestToken);
  const aud = audience(server, team);
  const idp = await fetchFn(`${requestUrl}${requestUrl.includes("?") ? "&" : "?"}audience=${encodeURIComponent(aud)}`, {
    headers: { Authorization: `bearer ${requestToken}`, Accept: "application/json" },
  });
  if (!idp.ok) throw new Refusal(`GitHub did not give an identity token (${idp.status})`);
  const subject = (await idp.json()).value;
  if (typeof subject !== "string" || !TOKEN.test(subject)) throw new Refusal("GitHub's identity token is not in the expected form");
  mask(subject);
  const app = appName(env);
  if (!app) throw new Refusal("the `app` input is not the id of a Production deployment");
  const answer = await fetchFn(`${server.replace(/\/+$/, "")}/admin/v1/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ grant: "federate", team, subjectToken: subject, app }),
  });
  if (!answer.ok) {
    let why = "";
    let code = "";
    try {
      const body = await answer.json();
      why = String(body.error ?? "").slice(0, 300);
      code = typeof body.code === "string" && /^[a-z_]{1,64}$/.test(body.code) ? body.code : "";
    } catch {
      // the status alone
    }
    if (answer.status === 403 && code === "no_preview_key") return { key: null, sentence: why };
    const advice = ADVICE[code];
    const named = code && code !== "forbidden" ? ` ${code}` : "";
    throw new Refusal(
      `Rewindkey did not give a key (${answer.status}${named})${why ? `: ${why}` : ""}${advice ? `; ${advice}` : ""}`,
    );
  }
  const key = (await answer.json()).token;
  if (typeof key !== "string" || !TOKEN.test(key)) throw new Refusal("the key Rewindkey gave is not in the expected form");
  mask(key);
  return { key };
}
