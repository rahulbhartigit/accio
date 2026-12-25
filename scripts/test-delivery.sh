#!/bin/bash
# Exercise the exact SSM payload with local stand-ins for AWS, Docker and HTTPS.
set -euo pipefail
repo=$PWD
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
mkdir bin package package/deploy
export PATH="$tmp/bin:$PATH" FIXTURE="$tmp"
export AWS_REGION=us-east-1 DOMAIN=example.org INSTANCE=i-test BUCKET=test-releases
export GITHUB_SHA=0123456789012345678901234567890123456789 GITHUB_RUN_ID=12
mkdir scripts
cp "$repo"/scripts/{send-release,activate-release}.sh scripts/
cp "$repo/deploy/init.sh" package/deploy/
cat > bin/aws <<'AWS'
#!/bin/bash
set -eu
case "$1 $2" in
  "s3 cp")
    if [[ $3 == s3:* ]]; then cp "$FIXTURE/upload" "$4"; else cp "$3" "$FIXTURE/upload"; fi ;;
  "ssm send-command")
    while [[ $1 != --parameters ]]; do shift; done
    jq -r '.commands[0]' <<< "$2" | sed "s|/opt/tomato-live|$FIXTURE/host|g; /export PATH=/d" > command.sh
    echo test-id ;;
  "ssm get-command-invocation") echo Success ;;
  *) exit 1 ;;
esac
AWS
echo 'echo start-$(cat "$(dirname "$0")/../RELEASE") >> "$FIXTURE/log"' > package/deploy/start.sh
# Model docker compose exec -T draining its inherited standard input.
echo 'echo backup >> "$FIXTURE/log"; cat >/dev/null' > package/deploy/backup.sh
printf '%s\n' '#!/bin/sh' 'echo "{\"status\":\"ready\"}"' > bin/curl
printf '%s\n' '#!/bin/sh' 'exit 0' > bin/docker
printf '%s\n' '#!/bin/sh' 'exit 0' > bin/sleep
chmod +x bin/*
prepare() {
  export GITHUB_RUN_ATTEMPT=$1
  tag="$GITHUB_SHA-$GITHUB_RUN_ID-$1"
  echo "$tag" > package/RELEASE
  tar czf release.tar.gz -C package .
  bash scripts/send-release.sh
  grep -q "$FIXTURE/host" command.sh
}
prepare 1
sh command.sh
test "$(readlink host/current)" = "$tag"
test "$(stat -c %a host/.env.aws)" = 600
cp host/.env.aws original
first=$tag
prepare 2
echo tampered >> upload
if sh command.sh 2>/dev/null; then exit 1; fi
test ! -e "host/$tag"
cp release.tar.gz upload
sh command.sh
cmp original host/.env.aws
test "$(readlink host/current)" = "$tag"
second=$tag
echo 'exit 1' >> package/deploy/start.sh
prepare 3
if sh command.sh; then exit 1; fi
test "$(readlink host/current)" = "$second"
printf '%s\n' "start-$first" backup "start-$second" backup "start-$tag" "start-$second" | diff - log
# Simulate a truncated activation that exits zero without switching releases.
echo 'exit 0' > scripts/activate-release.sh
prepare 4
if sh command.sh; then exit 1; fi
test "$(readlink host/current)" = "$second"
echo 'Delivery tests passed'
