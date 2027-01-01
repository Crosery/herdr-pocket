import { RELEASE_REPO } from "@herdr-pocket/protocol";

// Keep the existing Settings commands for an administrator deploying on a server.
// First use is different: never request root and never reconfigure an existing relay.
export const RELAY_INSTALL_SCRIPT_URL = `https://raw.githubusercontent.com/${RELEASE_REPO}/main/scripts/install-relay.sh`;
const SYSTEM_INSTALL = `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s --`;
const QUICK_FLAGS = "--tunnel quick";
const RELAY_PORT = 7420; // scripts/install-relay.sh and deploy/docker/compose.yml default loopback port.
const HEALTH_CHECK_SECONDS = 3; // Same per-request limit as wait_health in the installer.
export const LAN_RELAY_CMD = `${SYSTEM_INSTALL} --port ${RELAY_PORT}`;
export const CF_QUICK_TUNNEL_CMD = `${SYSTEM_INSTALL} ${QUICK_FLAGS}`;

const PROJECT = "atmamis-quick"; // compose.yml otherwise selects the production project "atmamis".
const DIRECTORY = `$HOME/.${PROJECT}`;
const MANAGE = `COMPOSE_PROJECT_NAME=${PROJECT} "${DIRECTORY}/atmamis-relay"`;

// Data only, copied by the user. Run in a child Bash so exit/traps and Docker
// settings never leak into their terminal. The installer force-recreates its
// project and removes orphans, so protect stopped containers and volumes too.
const COMMAND = `bash <<'ATMAMIS_QUICK'
set -eu
fail() { echo "$1" >&2; exit 1; }
[ "$(id -u)" != 0 ] || fail "请用普通用户运行，或改用官方登录。"
dir="${DIRECTORY}"
[ ! -e "$dir" ] || fail "初始化目录已存在，未覆盖。请查看已有邀请或改用官方登录。"
unset COMPOSE_FILE COMPOSE_PROFILES RELAY_BIND RELAY_PORT POCKET_IMAGE ATMAMIS_REPO HERDR_POCKET_REPO
export COMPOSE_PROJECT_NAME=${PROJECT}
case "\${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}" in
  unix://*) ;;
  *) fail "需要本机 Docker，请检查 Docker 上下文或改用官方登录。" ;;
esac
docker compose version
filter="label=com.docker.compose.project=$COMPOSE_PROJECT_NAME"
containers=$(docker ps -aq --filter "$filter")
volumes=$(docker volume ls -q --filter "$filter")
networks=$(docker network ls -q --filter "$filter")
[ -z "$containers$volumes$networks" ] || fail "快速中转已存在，未改动已有服务。"
file=$(mktemp)
trap 'rm -f "$file"' EXIT
curl -fsSL -o "$file" '${RELAY_INSTALL_SCRIPT_URL}'
[ -s "$file" ] || fail "下载的安装脚本为空，未执行。"
bash -n "$file"
mkdir -m 700 "$dir"
result=0
bash "$file" --docker --dir "$dir" ${QUICK_FLAGS} </dev/null || result=$?
if [ -f "$dir/.env" ]; then echo "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME" >> "$dir/.env"; fi
[ "$result" = 0 ] || fail "启动失败，请检查 Docker 和端口 ${RELAY_PORT}，或改用官方登录。"
url=$(sed -n 's/^POCKET_PUBLIC_URL=//p' "$dir/relay.env")
case "$url" in
  https://*.trycloudflare.com) curl -fsS --max-time ${HEALTH_CHECK_SECONDS} "$url/v1/health" >/dev/null || fail "公网尚不可达，请稍后重试或改用官方登录。" ;;
  *) fail "未获得临时公网地址，请检查网络或改用官方登录。" ;;
esac
echo "公网已连通。请复制上方 link= 后的完整邀请链接。"
ATMAMIS_QUICK`;

function terminalFor(platform: string) {
  if (/android|iphone|ipad|harmony|h5-ios/i.test(platform)) {
    return { terminal: "电脑上的 Bash", prerequisite: "请在电脑上启动 Docker" };
  }
  if (/windows|\bwin(32|64)\b/i.test(platform)) {
    return { terminal: "WSL 2 的 Bash", prerequisite: "启动 Docker Desktop 并启用 WSL 集成，不要用 PowerShell" };
  }
  if (/mac|darwin/i.test(platform)) {
    return { terminal: "macOS 终端", prerequisite: "启动 Docker Desktop" };
  }
  if (/linux/i.test(platform)) {
    return { terminal: "Linux 的 Bash", prerequisite: "当前普通用户需有本机 Docker 权限" };
  }
  return { terminal: "电脑上的 Bash", prerequisite: "启动本机 Docker，Windows 请用 WSL 2" };
}

export function quickRelaySetup(platform = "") {
  const { terminal, prerequisite } = terminalFor(platform);
  return {
    terminal,
    requirement: `${prerequisite}。需要 Docker Compose v2、curl 和空闲端口 ${RELAY_PORT}。`,
    command: COMMAND,
    setupCommand: `${MANAGE} setup`,
    stopCommand: `${MANAGE} stop`,
    docsUrl: `https://github.com/${RELEASE_REPO}/blob/main/docs/deploy/cloudflare-tunnel.md`,
  };
}
