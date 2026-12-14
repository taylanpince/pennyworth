#!/usr/bin/env node
// `docker compose config --format json` on stdin → each service's shape on stdout, one line each, in the
// fields and format `docker inspect` gives verify-security.sh for a running container (tab-separated):
//   name, mounts (source|destination|writable;…), port bindings (Docker's JSON), privileged, security
//   options (JSON), dropped capabilities (JSON), network mode.
// So CI (`verify-security.sh --static`) runs the same container rules on compose.yaml that the server
// runs on its containers after a deploy. Plain Node, no dependencies.
import { readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(0, "utf8"));
const secretFiles = Object.fromEntries(Object.entries(config.secrets ?? {}).map(([name, s]) => [name, s.file ?? name]));

for (const [name, svc] of Object.entries(config.services ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
  const mounts = [
    // Docker lists tmpfs mounts apart from .Mounts, so they're left out here too.
    ...(svc.volumes ?? []).filter((v) => v.type !== "tmpfs").map((v) => `${v.source ?? ""}|${v.target}|${v.read_only ? "false" : "true"}`),
    // Compose mounts a secret as a read-only bind at its target (default /run/secrets/<name>).
    ...(svc.secrets ?? []).map((s) => `${secretFiles[s.source] ?? s.source}|${s.target?.startsWith("/") ? s.target : `/run/secrets/${s.target ?? s.source}`}|false`),
  ]
    .map((m) => `${m};`)
    .join("");
  // Docker's PortBindings: {"<container port>/<protocol>": [{HostIp, HostPort}]}, keys sorted (Go's JSON).
  const bindings = {};
  for (const p of svc.ports ?? []) {
    if (p.published === undefined || p.published === "") continue;
    (bindings[`${p.target}/${p.protocol ?? "tcp"}`] ??= []).push({ HostIp: p.host_ip ?? "", HostPort: String(p.published) });
  }
  const ports = JSON.stringify(Object.fromEntries(Object.entries(bindings).sort(([a], [b]) => a.localeCompare(b))));
  const fields = [name, mounts, ports, String(svc.privileged === true), JSON.stringify(svc.security_opt ?? null), JSON.stringify(svc.cap_drop ?? null), svc.network_mode ?? "bridge"];
  if (fields.some((f) => /[\t\n]/.test(f))) throw new Error(`${name}: a tab or newline in its config`);
  process.stdout.write(`${fields.join("\t")}\n`);
}
