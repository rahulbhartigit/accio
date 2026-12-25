# Automatic EC2 delivery

Use this path for a fresh EC2 host with Docker and Compose installed. It replaces the manual upload section of the [deployment guide](DEPLOYMENT_PLAN.md). It uses the existing EC2 instance, Docker PostgreSQL and Redis. If a manual tomato-deploy stack is already running, preserve its .env.aws and take a backup before switching. The project name and database volumes are shared.

## One-time setup

### 1. Prepare the hostname

Associate your Elastic IP with the instance. Point a DNS A record such as api.example.com at it. Alternatively, replace the dots in the IP with dashes and append .sslip.io for a temporary demo hostname. Test DNS from your laptop with `getent ahostsv4 api.example.com`. The result must include your public IP. Allow TCP 80 and 443 inbound, SSH from your IP only and outbound HTTPS. Keep the SSH key on your laptop.

### 2. Create the delivery resources in AWS

1. In IAM → Identity providers, look for token.actions.githubusercontent.com. If present verify sts.amazonaws.com is an audience. Leave the provider intact.
2. In the instance's region open CloudFormation → Stacks → Create stack → With new resources (standard). Choose an existing template → Upload a template file. Select [infra/ci.yml](../infra/ci.yml) from the checkout.
3. Choose Next. Name the stack tomato-delivery. Set InstanceId to the running EC2 instance, PublicDomain to the lowercase hostname without https:// or path, and ExistingGitHubProvider to yes only if the provider already exists.
4. Keep the remaining defaults. Review the resources, acknowledge IAM creation and submit. Wait for CREATE_COMPLETE. This creates a private release bucket with two-day object expiry, an instance profile and a GitHub role. It creates the OIDC provider only if requested. It does not launch another instance.
5. Open the stack's Outputs tab. Copy the InstanceProfile value. In EC2 → Instances select the server → Actions → Security → Modify IAM role. Select that profile and update. If an existing role provides other permissions, reconcile those before replacing it.

The GitHub role trusts only main for rahulbhartigit/accio and supports both [GitHub subject formats](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws). Anyone able to change trusted main workflows can run commands as root on this server. Restrict write access, protect main and review workflow, deployment and dependency changes. Do not allow unreviewed code onto main.

### 3. On EC2 via SSH

These commands assume standard Ubuntu 24.04 with snap. Check for an existing agent first. If a Debian-package agent is installed, start that service instead of installing a second agent.

```sh
sudo docker compose version
command -v aws || sudo snap install aws-cli --classic
if dpkg-query -W -f='${Status}' amazon-ssm-agent 2>/dev/null | grep -q 'install ok installed'; then
  sudo systemctl enable --now amazon-ssm-agent
  sudo systemctl restart amazon-ssm-agent
else
  sudo snap list amazon-ssm-agent || sudo snap install amazon-ssm-agent --classic
  sudo snap start --enable amazon-ssm-agent
  sudo snap restart amazon-ssm-agent
fi
aws sts get-caller-identity --query Arn --output text
```

The ARN should show the stack's assumed host role. No aws configure or long-lived keys are needed. Wait for the instance to appear online in Systems Manager → Fleet Manager. If offline, verify the role, outbound HTTPS and [SSM Agent](https://docs.aws.amazon.com/systems-manager/latest/userguide/agent-install-ubuntu-64-snap.html).

### 4. Configure GitHub

In [Actions variables](https://github.com/rahulbhartigit/accio/settings/variables/actions) choose New repository variable. Name it **TOMATO_AWS** and paste the entire GitHubVariable JSON output from CloudFormation without extra quotes. It contains identifiers and the public hostname. Never upload .pem files, .env.aws or access keys. Ensure Actions is enabled for the repository and allows the official actions used in the workflow.

### 5. First release from your laptop

Review git status including untracked files. Include the workflow, scripts, deploy directory, Compose files, Dockerfile, backend changes, tests and migrations in the commit. Exclude credentials and dist. Push to main or merge a reviewed PR. If the workflow is already on main, open [Tomato Live](https://github.com/rahulbhartigit/accio/actions/workflows/tomato.yml) → Run workflow → main. Use a fresh run or Re-run **all** jobs for retries because each attempt has its own image and artifact name.

## What happens on each push

PRs targeting main run validation only. Pushes to main touching release inputs listed in [.github/workflows/tomato.yml](../.github/workflows/tomato.yml) run validation and delivery. Documentation-only and test-only pushes to main skip deployment. Changes to infra/ci.yml need a CloudFormation stack update. Concurrent runs are serialized and pending runs can be superseded.

GitHub runs lint, type checks, build, disposable database tests, mocked delivery tests and a local HTTPS rehearsal of the packaged image. The deploy job receives [temporary AWS credentials](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws). It uploads the tested archive to private S3. SSM runs the download and checksum check under a lock. EC2 generates secrets once in /opt/tomato-live/.env.aws, backs up PostgreSQL before upgrades, applies migrations, starts Compose and checks TLS and /ready. GitHub then checks public HTTPS, /health, /ready and /docs. A single host may briefly interrupt requests and SSE while containers restart.

## Operations and recovery

On EC2 use the current release through its stable symlink.

```sh
sudo sh /opt/tomato-live/current/deploy/compose.sh ps -a
sudo sh /opt/tomato-live/current/deploy/compose.sh logs --tail 60 api worker caddy
sudo cat /opt/tomato-live/current/RELEASE
```

Before first success there is no current symlink. Use the SSM command ID from Actions under Systems Manager → Run Command → Command history. Inspect `sudo docker ps -a` and DNS if initial HTTPS fails. If the instance fails startup or the on-host HTTPS check, it tries the previous application release and fails the job. A public-only smoke failure after that check reports failure and leaves the new version running. Check DNS and security group rules. To revert a bad commit, revert the change on main via a reviewed PR. Keep migrations backward compatible. Schema changes are never automatically reversed.

Pre-release dumps live in /opt/tomato-live/backups. Arrange encrypted off-host copies, monitor disk use and rotate verified backups. Use the [operations timers and AWS alerts](OPERATIONS.md) for automated backups. Only if the timers are absent, a local dump-only fallback in sudo crontab -e is

```cron
15 2 * * * BACKUP_DIR=/opt/tomato-live/backups /bin/sh /opt/tomato-live/current/deploy/backup.sh
```

Follow the [monitoring and recovery instructions](DEPLOYMENT_PLAN.md#keep-it-running) using the current path above. GitHub Actions minutes and S3 storage and requests can incur charges. The bucket expires release archives separately from database backups. For teardown disable the workflow, detach the profile, empty the release bucket and delete the stack after checking whether any other role depends on the provider. Follow the EC2 teardown checklist separately.

## Evaluator proxy

On hosts with `/opt/tomato-live/evaluation/enabled`, the release uses its packaged [edge overlay](../evaluation/edge.yml) and [Caddyfile](../evaluation/Caddyfile). This lets a production deployment update the HTTPS routes for both hostnames. The evaluator application, credentials and volumes remain in their separate Compose project. The [manual evaluator setup](../evaluation/enable.sh) uses the host copy of the proxy configuration when first enabling the evaluator.

After deployment, check that the evaluator root redirects to `/docs` and that both hosts return 200 at `/ready`. See the [evaluation guide](EVALUATION.md) for a synthetic order test.
