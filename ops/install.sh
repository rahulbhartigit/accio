#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
test -f /opt/tomato-live/current/deploy/backup.sh
for task in backup monitor; do
  install -m 700 "$task" "/usr/local/sbin/tomato-$task"
  cat > "/etc/systemd/system/tomato-$task.service" <<UNIT
[Unit]
Description=Tomato Live $task
After=docker.service network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/tomato-$task
TimeoutStartSec=30min
UNIT
done
cat > /etc/systemd/system/tomato-backup.timer <<'UNIT'
[Unit]
Description=Daily Tomato Live PostgreSQL restore check
[Timer]
OnCalendar=*-*-* 02:15:00 UTC
Persistent=true
[Install]
WantedBy=timers.target
UNIT
cat > /etc/systemd/system/tomato-monitor.timer <<'UNIT'
[Unit]
Description=Tomato Live health checks
[Timer]
OnBootSec=1min
OnUnitActiveSec=1min
AccuracySec=5s
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl start tomato-backup.service
systemctl enable --now tomato-backup.timer tomato-monitor.timer
systemctl start tomato-monitor.service
systemctl list-timers 'tomato-*'
