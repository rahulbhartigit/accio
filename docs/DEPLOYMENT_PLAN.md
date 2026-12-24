# Tomato Live on AWS through January 31, 2027

Use the [GitHub Actions setup](CONTINUOUS_DEPLOYMENT.md) for continuous delivery. The manual upload steps below are an alternative for standalone releases.

Keep the service running through January 31 inclusive. Assuming India time, schedule teardown no earlier than February 1 IST, after confirming evaluation is complete. This is a low-traffic demo on one host. A host failure or maintenance can interrupt service. Capacity under sustained benchmark traffic is unverified.

## Credit plan

Allow 40 full days (960 hours) in us-east-1, N. Virginia. Check regional prices again if moving closer to users.

| Resource | Assumption | Before credits |
|---|---|---:|
| [Linux t3.small](https://aws.amazon.com/ec2/instance-types/t3/) | 960 hours × $0.0209 | $20.06 |
| [Encrypted gp3](https://aws.amazon.com/ebs/pricing/) | 30 GiB × $0.08 × 40/30, baseline performance | ~$3.20 |
| [One public IPv4](https://aws.amazon.com/vpc/pricing/) | 960 hours × $0.005 including attached Elastic IP | $4.80 |
| **Base estimate** | | **$28.06** |

Reserve $45 of the reported $100 for this deployment. Traffic, snapshots, DNS, taxes, other workloads and changing prices can affect the total. Confirm available credits, eligible services and the expiry date in Billing before launch. The [AWS Free plan](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/free-tier-plans.html) can end early when credits run out. Set a [$30 monthly cost budget](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-managing-costs.html) excluding credits, email alerts at 50%, 80% and forecast 100%. Alerts cannot cap spending. Check remaining account credits weekly and on January 25 and 30.

**Database choice.** Use PostgreSQL 16 on the encrypted EC2 disk for this window. The five-second sweep keeps Neon active. Even 0.25 CU × 744 hours in January is 186 CU-hours versus [100 on Free](https://neon.com/pricing). Paid Neon is separate from AWS credits. Local dev and tests stay isolated. No existing data is transferred.

## AWS console setup

1. With MFA enabled, select us-east-1. Launch one On-Demand Ubuntu Server 24.04 LTS x86-64 t3.small (2 vCPU, 2 GiB) with encrypted 30 GiB gp3, IMDSv2 required, and an SSH key pair. Keep the private key on your computer. Select [Standard CPU credits](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/burstable-performance-instances-how-to.html) to avoid surplus charges. Sustained CPU use can throttle. Avoid Spot interruptions.
2. Use a public subnet with a route to an internet gateway and outbound access for image pulls, updates and certificate issuance. Allow inbound TCP 80 and 443 from 0.0.0.0/0 and 22 from your IP /32 only. Leave all other inbound ports closed. No NAT gateway, load balancer, RDS, ElastiCache or application IAM keys required.
3. Allocate and associate one Elastic IP. Set your DNS A record to it. Remove stale AAAA records for this name. For a temporary demo you can try a dashed address such as 203-0-113-10.sslip.io with your actual IP. Shared DNS and certificate limits make your own subdomain preferable.
4. Configure EC2 status check alerts and monitor CPUCreditBalance. Retain an encrypted snapshot before risky changes. Verify termination and root disk deletion settings before teardown.

## Upload and launch

The prepared archive contains the amd64 app image, release tag, Compose files and deployment scripts. PostgreSQL, Redis and Caddy are pulled on the host. To build a future release from the project root with Docker, use a unique tag and update the filenames below.

```sh
sh deploy/package.sh jan31-v2
(cd dist && sha256sum aws-jan31-v2.tar.gz > aws-jan31-v2.tar.gz.sha256)
sh scripts/check-aws-release.sh dist/aws-jan31-v2.tar.gz
```

On your computer for the prepared release, substitute your actual key and IP. Verify the host key fingerprint when connecting.

```sh
KEY=~/Downloads/tomato.pem
IP=203.0.113.10
chmod 400 "$KEY"
scp -i "$KEY" dist/aws-jan31-v1.tar.gz dist/aws-jan31-v1.tar.gz.sha256 ubuntu@"$IP":
ssh -i "$KEY" ubuntu@"$IP"
```

On Ubuntu, follow [Docker's apt repository installation](https://docs.docker.com/engine/install/ubuntu/#install-using-the-apt-repository) including the Compose plugin (v2.24.4+). No host Node, database or Git installation is needed. Verify DNS resolves to your Elastic IP before starting. Replace api.example.com below.

```sh
sudo systemctl enable --now docker
sudo docker compose version
sha256sum -c aws-jan31-v1.tar.gz.sha256 && mkdir -m 700 ~/tomato && tar -xzf aws-jan31-v1.tar.gz -C ~/tomato
cd ~/tomato
sh deploy/init.sh api.example.com
```

Keep .env.aws private (mode 600). Save an encrypted copy separately. The initializer refuses to overwrite existing credentials. Keep PG_PASSWORD stable for existing volumes. Share PAYMENT_WEBHOOK_SECRET only with your trusted webhook signer. CORS defaults to disabled. For a separate browser frontend set CORS_ORIGIN to its exact HTTPS origin without a trailing slash. Production disables eval actor creation and requires rate limiting. Use ordinary registration and login for demo actors. AI support uses the offline fallback and dispatch uses distance estimates unless you supply an external OSRM_URL. The small instance doesn't host a routing graph.

**Optional paid Neon**. Before first start, set NEON_DATABASE_URL in .env.aws to the pooled TLS connection string for a dedicated database. The migrator uses a direct session. Run `sudo sh deploy/start.sh --neon` and use `sudo sh deploy/compose.sh --neon ps` etc. consistently. Use Neon backups. Switching modes does not migrate records.

For the default EC2 database run the following on the host.

```sh
sudo sh deploy/start.sh
sudo sh deploy/compose.sh ps -a
sudo sh deploy/compose.sh logs --tail 80 migrate api worker caddy
curl -fsS https://api.example.com/ready
```

The migrator should exit 0. [Caddy](https://caddyserver.com/docs/automatic-https) needs working public DNS and reachable ports for certificate issuance. Allow a few minutes. From your local checkout run `BASE_URL=https://api.example.com CHECK_FLOW=false sh scripts/smoke.sh`. Verify /docs and authenticated SSE with a test order. /ops requires an admin token for its data. Publish the live URLs in README only after verification.

## Keep it running

- Monitor HTTPS /ready externally every minute with an email alert after two failures. /health only checks API liveness. /ready also checks PostgreSQL, Redis and a worker heartbeat expiring after 30 seconds by default. After investigating logs, restart a stopped worker with `sudo sh deploy/compose.sh up -d --no-deps worker`. Docker restarts crashed services, but an unhealthy status alone doesn't restart a container.
- Check `df -h`, `sudo docker stats --no-stream` and `sudo sh deploy/compose.sh exec -T redis redis-cli INFO memory`. Alert before Redis reaches its 128 MiB noeviction limit or disk reaches 80%. Redis uses AOF. Keep database and Redis volumes intact. Never use down -v on the deployment.
- Run `sudo sh deploy/backup.sh` daily and before updates. For automatic daily dumps add `15 2 * * * cd /home/ubuntu/tomato && /bin/sh deploy/backup.sh` via `sudo crontab -e` (host time). The script checks the dump catalog. Copy each dump off-host securely, verify a restore, and rotate old backups. For example from your computer run `ssh -i "$KEY" ubuntu@"$IP" 'sudo cat /root/tomato-backups/tomato-TIMESTAMP.dump' > backup.dump` in a private directory using the actual filename. Keep at least seven daily copies. The dump covers PostgreSQL only. Keep disk snapshots for whole-host recovery.
- Rehearse recovery on a fresh isolated host. Start PostgreSQL alone with `sudo sh deploy/compose.sh up -d --wait postgres`, then restore an empty database with `sudo sh deploy/compose.sh exec -T postgres pg_restore --exit-on-error -U tomato -d tomato < backup.dump`. Start the matching release and check migrations, orders and pending jobs before switching traffic. Avoid replaying old Redis jobs against a different database snapshot.
- For updates keep the previous archive, back up, unpack the new release into a fresh directory, preserve .env.aws with mode 600 and keep the tomato-deploy project name. Stop the old stack during a maintenance window, run start.sh from the new directory and update cron paths. For rollback use the previous archive with compatible schema or restore the matching backup first.
- After January 31 and sign-off, export final data and verify it. Remove DNS, terminate EC2, release the Elastic IP and check for retained volumes, snapshots and recurring backup schedules. Review Billing again after usage posts.
