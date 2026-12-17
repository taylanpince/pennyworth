import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.mjs";
import { checkConnections } from "../src/connections.mjs";
import { callerIdentityToken, FEDERATION_SCOPE, federatedToken, gcpSession } from "../src/gcp.mjs";
import { observeSection } from "../src/prompt.mjs";

const ra = {
  trust_anchor_arn: "arn:aws:rolesanywhere:ca-central-1:999999999999:trust-anchor/0f1e2d3c-aaaa-bbbb-cccc-000000000001",
  profile_arn: "arn:aws:rolesanywhere:ca-central-1:999999999999:profile/0f1e2d3c-aaaa-bbbb-cccc-000000000002",
  role_arn: "arn:aws:iam::999999999999:role/PennyworthRolesAnywhere",
};
const audience = "//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pennyworth/providers/aws";
const serviceAccount = "pennyworth-reader@proj-a.iam.gserviceaccount.com";
const federation = { audience, serviceAccount, rolesAnywhere: { region: "ca-central-1", trustAnchorArn: ra.trust_anchor_arn, profileArn: ra.profile_arn, roleArn: ra.role_arn, certificate: "/s/cert.pem", privateKey: "/s/key.tss2.pem" } };
const hub = { code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: "ASIAEXAMPLE", SecretAccessKey: "secret", SessionToken: "session", Expiration: "2026-12-17T13:00:00Z" }), stderr: "" };

/** Google's two endpoints, faked: STS then IAM Credentials. */
function google({ sts = { status: 200, body: { access_token: "federated", token_type: "Bearer", expires_in: 3600 } }, iam = { status: 200, body: { accessToken: "sa-token", expireTime: "2026-12-17T13:00:00Z" } } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    const a = String(url).startsWith("https://sts.googleapis.com/") ? sts : iam;
    return new Response(JSON.stringify(a.body), { status: a.status });
  };
  return { calls, fetchImpl };
}

describe("Google Cloud through workload identity federation (D-105)", () => {
  it("is configured only on top of Roles Anywhere, with a provider name and a service account", () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-gcp-fed-config-"));
    writeFileSync(join(dir, "system.yaml"), 'paperclip:\n  company_id: "00000000-0000-4000-8000-000000000001"\n');
    const old = process.env.PENNYWORTH_CONFIG_DIR;
    process.env.PENNYWORTH_CONFIG_DIR = dir;
    const configure = (gcp, aws = { auth: "roles-anywhere", roles_anywhere: ra, accounts: [] }) => {
      writeFileSync(join(dir, "runner.yaml"), JSON.stringify({ gcp, aws, devshells: {} }));
      return loadConfig().gcp;
    };
    try {
      assert.equal(configure({ projects: ["p"] }).auth, "user");
      assert.equal(configure({ projects: ["p"] }).federation, undefined);
      const fed = configure({ auth: "federation", federation: { audience, service_account: serviceAccount } });
      assert.equal(fed.federation.audience, audience);
      assert.equal(fed.federation.serviceAccount, serviceAccount);
      assert.equal(fed.federation.rolesAnywhere.roleArn, ra.role_arn);
      // The user's sign-ins stay hidden from jobs either way.
      assert.ok(fed.hidden.some((p) => p.endsWith(".config/gcloud")));
      assert.throws(() => configure({ auth: "federation", federation: { audience, service_account: serviceAccount } }, { auth: "sso" }), /roles-anywhere/);
      assert.throws(() => configure({ auth: "federation", federation: { audience: "projects/123/pools/p", service_account: serviceAccount } }), /audience/);
      assert.throws(() => configure({ auth: "federation", federation: { audience, service_account: "me@example.com" } }), /service_account/);
      assert.throws(() => configure({ auth: "key" }), /user or federation/);
    } finally {
      if (old === undefined) delete process.env.PENNYWORTH_CONFIG_DIR;
      else process.env.PENNYWORTH_CONFIG_DIR = old;
    }
  });

  it("signs GetCallerIdentity for Google to check with AWS, bound to the provider", () => {
    const token = callerIdentityToken({ accessKeyId: "ASIAEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", sessionToken: "session" }, "ca-central-1", audience, new Date("2026-12-17T12:00:00.123Z"));
    const t = JSON.parse(decodeURIComponent(token));
    assert.equal(t.url, "https://sts.ca-central-1.amazonaws.com/?Action=GetCallerIdentity&Version=2011-06-15");
    assert.equal(t.method, "POST");
    const h = Object.fromEntries(t.headers.map(({ key, value }) => [key, value]));
    assert.equal(h["x-goog-cloud-target-resource"], audience);
    assert.equal(h["x-amz-date"], "20261217T120000Z");
    assert.equal(h["x-amz-security-token"], "session");
    // Pinned: the same signing was accepted by AWS's STS live (2026-12-17).
    assert.equal(
      h.Authorization,
      "AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20261217/ca-central-1/sts/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token;x-goog-cloud-target-resource, Signature=70dee8f30cf5eaf40ea8671fe3d73df299d58ebd97cc871e170859973fb4d216",
    );
    assert.ok(!token.includes("wJalrXUtnFEMI"), "the secret key never leaves");
  });

  it("exchanges the hub role's credentials for the service account's one-hour token", async () => {
    const argvs = [];
    const exec = async (argv) => (argvs.push(argv), hub);
    const { calls, fetchImpl } = google();
    const t = await federatedToken(federation, { fetchImpl, exec });
    assert.equal(t.token, "sa-token");
    assert.equal(t.expiresAt, Date.parse("2026-12-17T13:00:00Z"));
    assert.equal(argvs[0][0], "aws_signing_helper");
    assert.ok(argvs[0].includes(ra.role_arn) && argvs[0].includes("/s/key.tss2.pem"));
    assert.equal(calls[0].url, "https://sts.googleapis.com/v1/token");
    assert.equal(calls[0].body.audience, audience);
    assert.equal(calls[0].body.subject_token_type, "urn:ietf:params:aws:token-type:aws4_request");
    assert.equal(calls[0].init.headers.authorization, undefined);
    assert.equal(calls[1].url, `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`);
    assert.equal(calls[1].init.headers.authorization, "Bearer federated");
    assert.deepEqual(calls[1].body, { scope: [FEDERATION_SCOPE], lifetime: "3600s" });
  });

  it("says which step failed, without passing secrets on", async () => {
    const { fetchImpl } = google();
    const failing = async (exec, f = fetchImpl) => federatedToken(federation, { fetchImpl: f, exec }).then(() => assert.fail("no error"), (e) => e);
    let e = await failing(async () => ({ code: 1, stdout: "", stderr: "spawn aws_signing_helper ENOENT" }));
    assert.equal(e.state, "refused");
    assert.match(e.message, /PATH/);
    e = await failing(async () => ({ code: 1, stdout: "", stderr: "", timedOut: true }));
    assert.equal(e.state, "unavailable");
    assert.match(e.message, /30 seconds/);
    e = await failing(async () => ({ code: 1, stdout: "", stderr: "2026/12/17 error\nAccessDeniedException: Untrusted signing certificate\n" }));
    assert.match(e.message, /Untrusted signing certificate/);
    e = await failing(async () => hub, google({ sts: { status: 403, body: { error: "unauthorized_client", error_description: "The given credential is rejected by the attribute condition." } } }).fetchImpl);
    assert.equal(e.state, "refused");
    assert.match(e.message, /STS[^\n]*403: The given credential is rejected by the attribute condition/);
    e = await failing(async () => hub, google({ iam: { status: 403, body: { error: { code: 403, message: "Permission 'iam.serviceAccounts.getAccessToken' denied" } } } }).fetchImpl);
    assert.match(e.message, /Impersonating pennyworth-reader@[^\n]*getAccessToken/);
    e = await failing(async () => hub, google({ sts: { status: 503, body: {} } }).fetchImpl);
    assert.equal(e.state, "unavailable");
    e = await failing(async () => hub, async () => {
      throw new TypeError("fetch failed");
    });
    assert.equal(e.state, "unavailable");
    assert.ok(!/secret|session/.test(e.message));
    // Shell metacharacters in the paths never reach the helper.
    e = await federatedToken({ ...federation, rolesAnywhere: { ...federation.rolesAnywhere, privateKey: "/s/k;rm -rf" } }, { fetchImpl, exec: async () => assert.fail("ran") }).catch((x) => x);
    assert.equal(e.state, "refused");
  });

  it("gives jobs the service account's token in their gcloud config, and tells the agent whose it is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-gcp-fed-"));
    const { fetchImpl } = google();
    const s = await gcpSession({ gcp: { auth: "federation", federation }, dir: join(dir, "job"), project: "proj-a", fetchImpl, exec: async () => hub });
    assert.equal(s.state, "ok");
    assert.equal(readFileSync(join(dir, "job/token"), "utf8"), "sa-token");
    assert.deepEqual(Object.keys(s.env), ["CLOUDSDK_CONFIG"]);
    s.done();
    assert.ok(!existsSync(join(dir, "job")));
    const o = observeSection("Taylan", { gcp: { state: "ok", projects: ["proj-a"], serviceAccount } });
    assert.match(o, /Pennyworth's own read-only service account \(`pennyworth-reader@proj-a/);
    assert.doesNotMatch(o, /with their access/);
  });

  it("shows the service account on Settings, with no sign-in file needed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pw-gcp-fed-conn-"));
    const cfg = { secretsDir: dir, gcp: { auth: "federation", federation, credentialsFile: join(dir, "none.json"), projects: ["proj-a"] }, aws: { accounts: [] } };
    const checks = await checkConnections(cfg, { fetchImpl: async () => Response.json({}), exec: async () => ({ code: 1, stdout: "", stderr: "" }), gcp: async (g) => (assert.equal(g.auth, "federation"), { token: "t" }), home: dir });
    const g = checks.find((c) => c.id === "gcloud");
    assert.equal(g.state, "ok");
    assert.match(g.accounts[0].label, /^pennyworth-reader@proj-a\.iam\.gserviceaccount\.com \(federated from AWS\) · projects: proj-a/);
  });
});
