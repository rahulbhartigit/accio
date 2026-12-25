#!/bin/bash
set -euo pipefail
[[ $BUCKET =~ ^[a-z0-9.-]+$ && $DOMAIN =~ ^[a-z0-9.-]+$ && $AWS_REGION =~ ^[a-z0-9-]+$ ]]
id="$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
[[ $id =~ ^[a-f0-9]{40}-[0-9]+-[0-9]+$ ]]
digest=$(sha256sum release.tar.gz | cut -d' ' -f1)
url="s3://$BUCKET/releases/$id.tar.gz"
aws s3 cp release.tar.gz "$url" --only-show-errors
# SSM invokes /bin/sh as root. Keep secrets and the Docker socket on EC2.
command=$(cat <<REMOTE
set -eu
umask 077
export PATH=/snap/bin:/usr/local/bin:\$PATH
mkdir -p /opt/tomato-live
cd /opt/tomato-live
exec 9>.lock
flock -w 300 9
aws s3 cp '$url' release.tar.gz --region '$AWS_REGION' --only-show-errors
echo '$digest  release.tar.gz' | sha256sum -c -
mkdir '$id'
tar -xzf release.tar.gz -C '$id'
rm release.tar.gz
REMOTE
)
# Docker Compose can read stdin during backup. Give Bash a script file and
# require the release pointer to change before SSM can report success.
command+=$'\n'"cat > '$id/activate-release.sh' <<'ACTIVATE'
$(cat scripts/activate-release.sh)
ACTIVATE
bash '$id/activate-release.sh' '$id' '$DOMAIN' </dev/null
test \"\$(readlink current)\" = '$id'
test \"\$(cat current/RELEASE)\" = '$id'"
params=$(jq -cn --arg cmd "$command" '{commands:[$cmd],executionTimeout:["900"]}')
cid=$(aws ssm send-command --document-name AWS-RunShellScript --instance-ids "$INSTANCE" \
  --timeout-seconds 120 --parameters "$params" --query Command.CommandId --output text)
echo "Systems Manager command $cid"
for attempt in {1..215}; do
  sleep 5
  if ! status=$(aws ssm get-command-invocation --command-id "$cid" --instance-id "$INSTANCE" --query Status --output text); then
    if ((attempt < 6)); then continue; fi
    exit 1
  fi
  case "$status" in
    Success) exit 0 ;;
    Pending|InProgress|Delayed) continue ;;
    *) echo "Deployment $status. Inspect command $cid in AWS Systems Manager."; exit 1 ;;
  esac
done
echo 'Timed out waiting for SSM'
exit 1
