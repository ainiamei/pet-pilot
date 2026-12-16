#!/usr/bin/env node
/**
 * One-command HTTPS (Nginx + Let's Encrypt Certbot) setup helper for PetPilot ECS Download Center.
 *
 * Usage:
 *   npm run setup:ecs:https -- --domain dl.example.com --email ops@example.com --dry-run
 *   npm run setup:ecs:https -- --domain dl.example.com --email ops@example.com --apply
 *
 * Prerequisites before `--apply`:
 *   1. Point DNS A-record of `<domain>` -> ECS_HOST (default 106.14.137.99)
 *   2. Open inbound TCP 80 and 443 in Aliyun ECS Security Group
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const k = t.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i++;
      }
    }
  }
  return flags;
}

function buildNginxConfig(domain, remoteDir) {
  return `server {
    listen 80;
    server_name ${domain};

    location ^~ /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location /downloads/petpilot/ {
        alias ${remoteDir}/;
        autoindex off;
        add_header Accept-Ranges bytes;
        add_header Cache-Control "no-cache" always;
        sendfile on;
        tcp_nopush on;
    }

    location = / {
        return 302 /downloads/petpilot/;
    }
}
`;
}

function buildRemoteScript(domain, email, remoteDir) {
  const nginxConf = buildNginxConfig(domain, remoteDir);
  return `set -euo pipefail
mkdir -p /var/www/certbot "${remoteDir}"
cat <<'EOF' > /etc/nginx/conf.d/petpilot-${domain}.conf
${nginxConf}EOF
nginx -t && systemctl reload nginx
if ! command -v certbot >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y && apt-get install -y certbot python3-certbot-nginx
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y certbot python3-certbot-nginx
  elif command -v yum >/dev/null 2>&1; then
    yum install -y epel-release && yum install -y certbot python3-certbot-nginx
  fi
fi
certbot --nginx -d "${domain}" ${email ? `--email "${email}"` : '--register-unsafely-without-email'} --agree-tos --non-interactive --redirect
nginx -t && systemctl reload nginx
echo "✅ HTTPS enabled for https://${domain}/downloads/petpilot/"
`;
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  const domain = String(flags.domain || '').trim();
  const email = String(flags.email || '').trim();
  const remoteDir = process.env.ECS_REMOTE_DIR || '/var/www/petpilot-downloads';
  const ecsHost = process.env.ECS_HOST || '106.14.137.99';
  const ecsUser = process.env.ECS_USER || 'root';
  const sshKey = process.env.ECS_SSH_KEY || path.join(os.homedir(), '.ssh', 'id_ed25519_aliyun_ecs');

  if (!domain || !/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(domain)) {
    console.error('❌ 请通过 --domain 指定有效域名，例如：npm run setup:ecs:https -- --domain dl.example.com --dry-run');
    process.exit(1);
  }

  const script = buildRemoteScript(domain, email, remoteDir);
  if (!flags.apply || flags['dry-run']) {
    console.log(`🔒 [DRY-RUN] 将为 https://${domain}/downloads/petpilot/ 生成 Nginx + Certbot 配置（目标 ${ecsUser}@${ecsHost}）：\n`);
    console.log(script);
    console.log('ℹ️ 确认 DNS A 记录已指向 ECS 且安全组开放 80/443 后，追加 --apply 即可远程执行。');
    return;
  }

  if (!fs.existsSync(sshKey)) {
    throw new Error(`找不到 SSH 私钥：${sshKey}（可通过 ECS_SSH_KEY 指定）`);
  }
  execFileSync('ssh', ['-i', sshKey, `${ecsUser}@${ecsHost}`, 'bash -s'], {
    input: script,
    stdio: ['pipe', 'inherit', 'inherit']
  });
}

main();
