# Tomato Live operations

The EC2 systemd timers are independent of Compose releases. On a replacement Ubuntu server with Docker, the AWS CLI snap, and an active /opt/tomato-live/current release, copy the ops directory to a private host directory and run `sudo bash ops/install.sh`. It takes a first dump and starts both timers. Avoid duplicate cron jobs.

## Connect AWS

1. In us-east-1 create a separate CloudFormation stack named tomato-operations with [operations.yml](../infra/operations.yml). Enter your alert email. Check HostRoleName against the IAM **role** attached to EC2 and Domain against the service DNS name. The defaults match the initial deployment. Leave CreateBudget at yes unless you already have equivalent alerts. Review and acknowledge IAM permissions.
2. Confirm the SNS subscription by email. From stack Outputs run the generated EnableOnEC2 command in the instance SSH session. This sets the bucket destination and triggers a verified upload and a health reading. The role can upload daily files but cannot retrieve or delete them through this policy.
3. Check the daily/ prefix of BucketName for a dump and its SHA-256 file. In Lambda open ProbeFunction and test with an empty JSON object. Expect PublicReady and BackupFresh both 1. The function checks HTTPS and object metadata every five minutes. It never downloads database contents.
4. Check CloudWatch → Alarms after 15 minutes. HostHealthy alarms on four bad or missing minutes out of five. PublicReady and BackupFresh alarm on two bad or missing periods out of three. A dump and companion checksum must both be under 26 hours old. Initial alarms can occur before activation. Publish a test message from SNS to AlertTopic to verify receipt.
5. Check Billing → Budgets → TomatoLiveMonthlyAccountSpend. This monitors monthly account spend excluding credits with email alerts above $15, $24 and $30 actual and $30 forecast. Forecast needs sufficient history. Budgets do not cap spend. Check remaining credit and expiry separately. If budget creation is denied, use CreateBudget=no and have the billing administrator create equivalent alerts.

## Daily checks and recovery

At 02:15 UTC the timer serializes with deployments, dumps PostgreSQL, restores into a disposable network-isolated PostgreSQL 16 container and checks the schema and orders. Local daily dumps older than seven full days are rotated after success. Pre-release dumps in backups/ are separate and require manual rotation. S3 uses encryption at rest, versioning, 14-day expiry and one additional day for noncurrent versions. Review costs and remove old versions after teardown. Keep an encrypted copy of .env.aws separately. Redis, secrets and the host filesystem are outside this database backup.

The minute timer probes /ready through local Caddy, checks backup age, root disk usage below 80% and at least 100 MiB available RAM. Review failures with these commands.

```sh
sudo systemctl list-timers 'tomato-*'
sudo journalctl -u tomato-monitor -u tomato-backup -n 30 --no-pager
sudo sh /opt/tomato-live/current/deploy/compose.sh ps -a
sudo systemctl start tomato-backup.service
```

For recovery, download matching objects with a separate authorized identity. In a private directory, verify the dump using the first field of the checksum file (the recorded path is on EC2).

```sh
file=tomato-YYYYMMDDTHHMMSSZ.dump
awk -v f="$file" '{print $1 "  " f}' "$file.sha256" | sha256sum -c -
```

Use the empty database restore procedure in [Deployment](DEPLOYMENT_PLAN.md#keep-it-running) on an isolated replacement host. Never overwrite a running production database. At teardown remove the operations stack before the delivery stack because it references the host role. The S3 bucket is retained with its expiry policy. Export wanted copies before expiry and explicitly delete the bucket when no longer needed.

## Production read test

On 2026-12-24 UTC, release `d6b9df6` served 100 successful public HTTPS GET requests in 24.25 seconds. A single external client sent 25 batches at one-second intervals with one concurrent request per endpoint. The client stopped on errors or latency over 3.5 seconds. Timings include network transit and response parsing.

| Endpoint | HTTP 200 | Median ms | p95 ms | Max ms |
|---|---:|---:|---:|---:|
| /health | 25 | 267 | 379 | 781 |
| /ready | 25 | 268 | 358 | 380 |
| /api/admin/operations | 25 | 279 | 731 | 928 |
| /api/admin/metrics/dispatch | 25 | 271 | 381 | 927 |
| Combined | 100 | 269 | 381 | 928 |

Both protected routes separately returned HTTP 401 without authentication. Readiness and the public docs passed again after testing. This small sample only measures light read traffic. It does not establish sustained throughput, concurrent dispatch capacity or SSE limits.
