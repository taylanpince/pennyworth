import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { anywhereArgv, runAws } from "./aws.mjs";

/**
 * Google Cloud for Engineer jobs (D-48, D-53). The sign-in is plain `gcloud auth application-default
 * login` (scripts/gcloud-auth.sh): the user's own access, cloud-platform. Narrower scopes on gcloud's
 * client got the sign-in blocked by Google's app policy (2026-10-30). A job never gets the refresh
 * token: the runner hands it a one-hour access token in a file its gcloud reads
 * (auth/access_token_file). Keeping to reads is the prompt's rule, and the user's IAM roles.
 *
 * With `gcp.auth: federation` (D-105) the token is Pennyworth's own read-only service account's
 * instead, reached through Workload Identity Federation from the AWS hub role atlas's TPM-held
 * certificate opens (D-104): no Google key, no sign-in, no 16-hour reauth, and IAM is the boundary.
 */
export class GcpAuthError extends Error {
  constructor(message, state = "expired") {
    super(message);
    this.state = state;
  }
}

/** A one-hour access token from the sign-in's refresh token: { token, expiresAt }. */
export async function accessToken(credentialsFile, fetchImpl = fetch) {
  if (!existsSync(credentialsFile)) throw new GcpAuthError("Google Cloud isn't signed in for Pennyworth (run scripts/gcloud-auth.sh)", "missing");
  const c = JSON.parse(readFileSync(credentialsFile, "utf8"));
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: c.refresh_token, client_id: c.client_id, client_secret: c.client_secret ?? "" });
  const res = await fetchImpl("https://oauth2.googleapis.com/token", { method: "POST", body, signal: AbortSignal.timeout(15_000) });
  const json = await res.json().catch(() => ({}));
  if (typeof json.access_token === "string" && json.access_token) return { token: json.access_token, expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000 };
  if (res.status >= 500) throw new GcpAuthError(`Google's token endpoint answered ${res.status}`, "unavailable");
  const detail = String(json.error_description ?? "");
  if (/rapt|reauth/i.test(detail)) throw new GcpAuthError("the Google Cloud session ended (16-hour reauth): run scripts/gcloud-auth.sh");
  throw new GcpAuthError(`Google refused the sign-in (${json.error ?? res.status}${detail ? `: ${detail}` : ""}): run scripts/gcloud-auth.sh`);
}

/** The service account token's scope. IAM roles are the boundary; cloud-platform is what GKE's API takes. */
export const FEDERATION_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const hmac = (key, s) => createHmac("sha256", key).update(s).digest();

/**
 * The subject token Google's STS takes for an AWS identity: a SigV4-signed sts:GetCallerIdentity
 * request, which Google sends to AWS itself to learn who signed it. The provider's resource name is a
 * signed header, so the request can't be replayed to another pool. Nothing is sent to AWS from here.
 */
export function callerIdentityToken({ accessKeyId, secretAccessKey, sessionToken }, region, audience, now = new Date()) {
  const host = `sts.${region}.amazonaws.com`;
  const query = "Action=GetCallerIdentity&Version=2011-06-15";
  const amzDate = now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
  const headers = { host, "x-amz-date": amzDate, ...(sessionToken ? { "x-amz-security-token": sessionToken } : {}), "x-goog-cloud-target-resource": audience };
  const names = Object.keys(headers).sort();
  const signed = names.join(";");
  const request = ["POST", "/", query, names.map((n) => `${n}:${headers[n]}\n`).join(""), signed, sha256("")].join("\n");
  const scope = `${amzDate.slice(0, 8)}/${region}/sts/aws4_request`;
  const key = ["sts", "aws4_request"].reduce(hmac, hmac(hmac(`AWS4${secretAccessKey}`, amzDate.slice(0, 8)), region));
  const signature = createHmac("sha256", key).update(["AWS4-HMAC-SHA256", amzDate, scope, sha256(request)].join("\n")).digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return encodeURIComponent(JSON.stringify({ url: `https://${host}/?${query}`, method: "POST", headers: [{ key: "Authorization", value: authorization }, ...names.map((n) => ({ key: n, value: headers[n] }))] }));
}

/** Google's answer as JSON, with network failures and 5xx as "unavailable" and the rest as "refused". */
async function googlePost(fetchImpl, url, body, what, bearer) {
  let res;
  try {
    res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw new GcpAuthError(`${what} didn't answer (${String(err.message ?? err).slice(0, 120)})`, "unavailable");
  }
  const json = await res.json().catch(() => ({}));
  if (res.ok) return json;
  const detail = String(json.error_description ?? json.error?.message ?? json.error ?? "").slice(0, 200);
  throw new GcpAuthError(`${what} answered ${res.status}${detail ? `: ${detail}` : ""}`, res.status >= 500 ? "unavailable" : "refused");
}

/**
 * A one-hour token for Pennyworth's service account (D-105): the AWS hub role's credentials from the
 * TPM (aws_signing_helper, as for every AWS read), exchanged at Google's STS for a federated token,
 * which impersonates the service account. { token, expiresAt }.
 */
export async function federatedToken(f, { fetchImpl = fetch, exec = runAws, now = () => new Date() } = {}) {
  let argv;
  try {
    argv = anywhereArgv(f.rolesAnywhere);
  } catch (err) {
    throw new GcpAuthError(err.message, "refused");
  }
  const r = await exec(argv, { timeout: 30_000 });
  if (r.timedOut) throw new GcpAuthError("aws_signing_helper didn't answer within 30 seconds (the TPM or Roles Anywhere stalled)", "unavailable");
  let c;
  try {
    c = JSON.parse(r.stdout);
  } catch {}
  if (r.code !== 0 || !c?.AccessKeyId || !c?.SecretAccessKey) {
    const line = r.stderr.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? `exit ${r.code}`;
    throw new GcpAuthError(/ENOENT/.test(line) ? "aws_signing_helper isn't on the runner's PATH (scripts/server/provision-ubuntu.sh)" : `AWS Roles Anywhere didn't open the hub role for Google Cloud: ${line.slice(0, 200)}`, "refused");
  }
  const subject = callerIdentityToken({ accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken }, f.rolesAnywhere.region, f.audience, now());
  const sts = await googlePost(
    fetchImpl,
    "https://sts.googleapis.com/v1/token",
    {
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience: f.audience,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      subject_token_type: "urn:ietf:params:aws:token-type:aws4_request",
      subject_token: subject,
    },
    "Google's STS (workload identity federation)",
  );
  if (typeof sts.access_token !== "string" || !sts.access_token) throw new GcpAuthError("Google's STS answered without a token", "unavailable");
  const sa = await googlePost(
    fetchImpl,
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(f.serviceAccount)}:generateAccessToken`,
    { scope: [FEDERATION_SCOPE], lifetime: "3600s" },
    `Impersonating ${f.serviceAccount}`,
    sts.access_token,
  );
  if (typeof sa.accessToken !== "string" || !sa.accessToken) throw new GcpAuthError("IAM Credentials answered without a token", "unavailable");
  const expiresAt = Date.parse(sa.expireTime);
  return { token: sa.accessToken, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 3600_000 };
}

/** A one-hour token for the configured identity: the service account (federation) or the user's sign-in. */
export function gcpToken(gcp, { fetchImpl = fetch, exec = runAws } = {}) {
  return gcp.auth === "federation" ? federatedToken(gcp.federation, { fetchImpl, exec }) : accessToken(gcp.credentialsFile, fetchImpl);
}

/**
 * gcloud for one job: a config directory of its own (CLOUDSDK_CONFIG) whose properties point at the
 * token file, kept fresh while the job runs. Properties rather than CLOUDSDK_AUTH_* variables: Codex
 * drops variables named *TOKEN* from its tool calls. `state` is ok, missing, expired, refused or unavailable; the job runs either way, and the
 * prompt tells the agent what it has. `done()` stops the refresh and removes the token.
 */
export async function gcpSession({ gcp, credentialsFile, dir, project, log = () => {}, fetchImpl = fetch, exec = runAws, refreshMinutes = 40 }) {
  const mint = () => (gcp ? gcpToken(gcp, { fetchImpl, exec }) : accessToken(credentialsFile, fetchImpl));
  const config = join(dir, "config");
  const tokenFile = join(dir, "token");
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const write = ({ token }) => {
    const tmp = `${tokenFile}.tmp`;
    writeFileSync(tmp, token, { mode: 0o600 });
    renameSync(tmp, tokenFile);
  };
  const properties = (auth) => {
    mkdirSync(join(config, "configurations"), { recursive: true });
    writeFileSync(join(config, "active_config"), "default");
    writeFileSync(
      join(config, "configurations/config_default"),
      ["[core]", "disable_prompts = True", "disable_usage_reporting = True", ...(project ? [`project = ${project}`] : []), ...(auth ? ["[auth]", `access_token_file = ${tokenFile}`] : []), "[component_manager]", "disable_update_check = True", ""].join("\n"),
    );
  };
  const env = { CLOUDSDK_CONFIG: config };
  let state = "ok";
  let detail;
  try {
    write(await mint());
    properties(true);
  } catch (err) {
    properties(false);
    if (!(err instanceof GcpAuthError)) throw err;
    ({ state } = err);
    detail = err.message;
  }
  const timer =
    state === "ok"
      ? setInterval(() => {
          mint().then(write, (err) => log("gcp token refresh failed", { err: String(err.message ?? err).slice(0, 200) }));
        }, refreshMinutes * 60_000)
      : undefined;
  timer?.unref();
  return {
    state,
    detail,
    env,
    root: dir,
    done() {
      if (timer) clearInterval(timer);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
