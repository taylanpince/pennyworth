#!/usr/bin/env bash
# Pennyworth's Google Cloud identity (D-105): a read-only service account that atlas reaches through
# Workload Identity Federation from the AWS hub role (D-104, PennyworthRolesAnywhere), so the TPM key
# is the root of both clouds: no Google key, no sign-in, no 16-hour reauth. Run by an organization
# admin, from any machine with gcloud signed in as them. Idempotent: run it again after changing the
# permissions below.
#
#   scripts/gcp-federation.sh <organization id> <host project> <AWS hub account id>
#
# Makes, in the host project: the pool `pennyworth`, its AWS provider `aws-hub` (only sessions of the hub
# role in that account pass), and the service account `pennyworth-reader`, which only that role may
# impersonate. Grants it, on the organization: browser, logging.privateLogViewer, monitoring.viewer
# and the custom role pennyworthReader (PERMISSIONS below). Prints gcp: for config/runner.yaml.
#
# Not viewer, compute.viewer, run.viewer, cloudasset.viewer or iam.securityReviewer: their gets and
# lists return instance metadata (GKE's kube-env), Cloud Run and Cloud Functions environment variables,
# build steps and whole asset snapshots, which is where secrets live. Nor container.clusters.get/list:
# a cluster that issues client certificates (the default before GKE 1.12) returns its admin client key
# in masterAuth.clientKey, whatever the caller's permissions. Check what a permission's get or list
# returns before adding it.
set -euo pipefail
[ $# -eq 3 ] || { sed -n '2,13p' "$0"; exit 2; }
ORG="$1" PROJECT="$2" AWS_ACCOUNT="$3"
ROLE_NAME="${ROLE_NAME:-PennyworthRolesAnywhere}"
POOL=pennyworth PROVIDER=aws-hub SA_NAME=pennyworth-reader CUSTOM_ROLE=pennyworthReader
PERMISSIONS=(
  # Who can do what: policies, service accounts and their keys' metadata (never the keys).
  resourcemanager.organizations.getIamPolicy resourcemanager.folders.getIamPolicy resourcemanager.projects.getIamPolicy
  iam.serviceAccounts.get iam.serviceAccounts.list iam.serviceAccountKeys.get iam.serviceAccountKeys.list iam.roles.get iam.roles.list
  # The edge and the network: what's exposed, and how traffic reaches the backends.
  compute.addresses.get compute.addresses.list compute.globalAddresses.get compute.globalAddresses.list
  compute.backendBuckets.get compute.backendBuckets.list compute.backendServices.get compute.backendServices.list
  compute.firewalls.get compute.firewalls.list compute.firewallPolicies.get compute.firewallPolicies.list
  compute.forwardingRules.get compute.forwardingRules.list compute.globalForwardingRules.get compute.globalForwardingRules.list
  compute.healthChecks.get compute.healthChecks.list compute.networkEndpointGroups.get compute.networkEndpointGroups.list
  compute.networks.get compute.networks.list compute.subnetworks.get compute.subnetworks.list
  compute.routers.get compute.routers.list compute.routes.get compute.routes.list
  compute.securityPolicies.get compute.securityPolicies.list compute.sslCertificates.get compute.sslCertificates.list
  compute.sslPolicies.get compute.sslPolicies.list compute.targetHttpProxies.get compute.targetHttpProxies.list
  compute.targetHttpsProxies.get compute.targetHttpsProxies.list compute.targetPools.get compute.targetPools.list
  compute.urlMaps.get compute.urlMaps.list compute.regions.list compute.zones.list
  dns.managedZones.get dns.managedZones.list dns.resourceRecordSets.get dns.resourceRecordSets.list
)
ORG_ROLES=(roles/browser roles/logging.privateLogViewer roles/monitoring.viewer "organizations/$ORG/roles/$CUSTOM_ROLE")

gc() {
  if command -v gcloud >/dev/null; then gcloud "$@"; else nix develop "${PENNYWORTH_DEVSHELLS:-$HOME/config/nixos}#pulumi" --command gcloud "$@"; fi
}
q() { gc --quiet "$@"; }
exists() { gc "$@" --format='value(name)' >/dev/null 2>&1; }

NUMBER="$(gc projects describe "$PROJECT" --format='value(projectNumber)')"
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"
POOL_NAME="projects/$NUMBER/locations/global/workloadIdentityPools/$POOL"
AUDIENCE="//iam.googleapis.com/$POOL_NAME/providers/$PROVIDER"

echo "== APIs in $PROJECT"
q services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com cloudresourcemanager.googleapis.com --project "$PROJECT"

echo "== pool $POOL and provider $PROVIDER (AWS account $AWS_ACCOUNT, role $ROLE_NAME only)"
exists iam workload-identity-pools describe "$POOL" --location global --project "$PROJECT" \
  || q iam workload-identity-pools create "$POOL" --location global --project "$PROJECT" --display-name Pennyworth \
    --description "Pennyworth's server (atlas), through its AWS Roles Anywhere hub role (D-104, D-105)"
provider=(--workload-identity-pool "$POOL" --location global --project "$PROJECT"
  --attribute-mapping "google.subject=assertion.arn,attribute.aws_role=assertion.arn.extract('assumed-role/{role}/')"
  --attribute-condition "assertion.arn.startsWith('arn:aws:sts::$AWS_ACCOUNT:assumed-role/$ROLE_NAME/')")
if exists iam workload-identity-pools providers describe "$PROVIDER" --workload-identity-pool "$POOL" --location global --project "$PROJECT"; then
  q iam workload-identity-pools providers update-aws "$PROVIDER" "${provider[@]}"
else
  q iam workload-identity-pools providers create-aws "$PROVIDER" "${provider[@]}" --account-id "$AWS_ACCOUNT"
fi

echo "== service account $SA"
exists iam service-accounts describe "$SA" --project "$PROJECT" \
  || q iam service-accounts create "$SA_NAME" --project "$PROJECT" --display-name "Pennyworth (read-only)" \
    --description "Pennyworth's reads across the organization (D-105); impersonated only from its AWS hub role"
q iam service-accounts add-iam-policy-binding "$SA" --project "$PROJECT" --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/$POOL_NAME/attribute.aws_role/$ROLE_NAME" >/dev/null

echo "== custom role $CUSTOM_ROLE (${#PERMISSIONS[@]} permissions) and the organization's grants"
perms="$(IFS=,; echo "${PERMISSIONS[*]}")"
if exists iam roles describe "$CUSTOM_ROLE" --organization "$ORG"; then
  q iam roles update "$CUSTOM_ROLE" --organization "$ORG" --permissions "$perms" >/dev/null
else
  q iam roles create "$CUSTOM_ROLE" --organization "$ORG" --title "Pennyworth reader" --stage GA \
    --description "Pennyworth's reads beyond logs and metrics: IAM policies, network and edge configuration, DNS (D-105)" \
    --permissions "$perms" >/dev/null
fi
for role in "${ORG_ROLES[@]}"; do
  q organizations add-iam-policy-binding "$ORG" --member "serviceAccount:$SA" --role "$role" --condition None >/dev/null
  echo "   $role"
done

cat <<EOF

Done. In config/runner.yaml on the server (aws.auth must be roles-anywhere):

gcp:
  auth: federation
  federation:
    audience: $AUDIENCE
    service_account: $SA
EOF
