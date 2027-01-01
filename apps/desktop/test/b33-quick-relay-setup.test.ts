import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RELEASE_REPO } from "@herdr-pocket/protocol";
import { CF_QUICK_TUNNEL_CMD, LAN_RELAY_CMD, quickRelaySetup, RELAY_INSTALL_SCRIPT_URL } from "../src/lib/quickRelaySetup.ts";

test("桌面首启按实际终端提示，Windows 不把 Bash 交给 PowerShell，平台值不能成为命令", () => {
  const plan = quickRelaySetup();
  for (const [pattern, platforms] of [
    [/WSL.*Bash/, ["win32", "windows", "h5-windows", "Mozilla/5.0 (Windows NT)"]],
    [/macOS/, ["darwin", "MacIntel", "h5-macos", "macos"]],
    [/Linux.*Bash/, ["linux", "h5-linux"]],
    [/电脑上的 Bash/, ["Linux; Android", "h5-ios", "openharmony", "web"]],
  ] as const) {
    for (const platform of platforms) {
      const actual = quickRelaySetup(platform);
      assert.match(actual.terminal, pattern);
      assert.match(actual.requirement, /Docker Compose v2/);
      assert.equal(actual.command, plan.command);
    }
  }
  assert.deepEqual(quickRelaySetup("$(exit 1)"), plan);
  assert.equal(new URL(plan.docsUrl).pathname, `/${RELEASE_REPO}/blob/main/docs/deploy/cloudflare-tunnel.md`);
  assert.equal(new URL(RELAY_INSTALL_SCRIPT_URL).pathname, `/${RELEASE_REPO}/main/scripts/install-relay.sh`);
  assert.equal(CF_QUICK_TUNNEL_CMD, `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s -- --tunnel quick`);
  assert.equal(LAN_RELAY_CMD, `curl -fsSL ${RELAY_INSTALL_SCRIPT_URL} | sudo bash -s -- --port 7420`);
});

// Give the child Bash a private PATH containing only local filesystem utilities.
// No real curl, Docker, privilege escalation or installation command is reachable.
function terminal(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "quick relay "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, TMPDIR: home, PATH: process.env.PATH };
  const init = spawnSync("bash", ["-ec", `
    for tool in bash mktemp mkdir rm sed chmod; do ln -s "$(type -P "$tool")" "$HOME/$tool"; done
  `], { cwd: home, env, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  const fixtures = join(home, "fixtures");
  writeFileSync(fixtures, `
    id() { if [ "$SCENARIO" = root ]; then echo 0; else echo 1; fi; }
    docker() {
      case "$1" in
        context) echo unix://local ;;
        compose) [ "$2" = version ] && [ "$SCENARIO" != missing-compose ] ;;
        ps|volume|network)
          [ "\${!#}" = "label=com.docker.compose.project=atmamis-quick" ] || return 1
          if [ "$1" = "$SCENARIO" ]; then echo existing; fi ;;
        *) return 1 ;;
      esac
    }
    curl() {
      if [ "$2" = -o ]; then
        [ "$4" = "$INSTALL_URL" ] || return 1
        echo "$3" > "$HOME/download"
        printf '%s' "$FAKE_INSTALLER" > "$3"
        [ "$SCENARIO" != partial ]
      else
        [ "\${!#}" = "$PUBLIC_URL/v1/health" ] && [ "$SCENARIO" != offline ]
      fi
    }
  `);
  const installer = `
    echo "$COMPOSE_PROJECT_NAME:$*" > "$HOME/started"
    [ "$SCENARIO" != failed ] || exit 1
    dir=$3
    echo COMPOSE_PROFILES=quicktunnel > "$dir/.env"
    if [ "$SCENARIO" = missing-url ]; then : > "$dir/relay.env"; else echo "POCKET_PUBLIC_URL=$PUBLIC_URL" > "$dir/relay.env"; fi
    echo 'echo "$COMPOSE_PROJECT_NAME:$1"' > "$dir/atmamis-relay"
    chmod +x "$dir/atmamis-relay"
  `;
  function run(command: string, scenario = "ok") {
    return spawnSync("bash", ["-c", command], {
      cwd: home, encoding: "utf8",
      env: { ...env, PATH: home, BASH_ENV: fixtures, FAKE_INSTALLER: installer, SCENARIO: scenario,
        INSTALL_URL: RELAY_INSTALL_SCRIPT_URL, PUBLIC_URL: "https://example.trycloudflare.com" },
    });
  }
  return { home, run, read: (name: string) => readFileSync(join(home, name), "utf8").trim() };
}

test("首启命令使用同一隔离的项目和用户目录，支持回查和停止，重复执行不覆盖", (t) => {
  const { command, setupCommand, stopCommand } = quickRelaySetup();
  const { home, run, read } = terminal(t);
  const result = run(command);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /公网已连通/);
  assert.equal(read("started"), `atmamis-quick:--docker --dir ${home}/.atmamis-quick --tunnel quick`);
  assert.equal(read(".atmamis-quick/.env"), "COMPOSE_PROFILES=quicktunnel\nCOMPOSE_PROJECT_NAME=atmamis-quick");
  assert.equal(existsSync(read("download")), false);
  assert.equal(run(setupCommand).stdout.trim(), "atmamis-quick:setup");
  assert.equal(run(stopCommand).stdout.trim(), "atmamis-quick:stop");
  assert.match(run(command).stderr, /初始化目录已存在/);
});

test("拒绝管理员和既有 Docker 资源；下载中断不得执行半包", (t) => {
  const { home, run, read } = terminal(t);
  const { command } = quickRelaySetup();
  for (const scenario of ["root", "missing-compose", "ps", "volume", "network", "partial"]) {
    assert.notEqual(run(command, scenario).status, 0, scenario);
    assert.equal(existsSync(join(home, "download")), scenario === "partial");
    assert.equal(existsSync(join(home, "started")), false);
  }
  assert.equal(existsSync(read("download")), false);
});

for (const scenario of ["failed", "missing-url", "offline"]) {
  test(`安装失败、无公网地址或公网不可达时不可报连接成功：${scenario}`, (t) => {
    const { run, read } = terminal(t);
    const result = run(quickRelaySetup().command, scenario);
    assert.match(read("started"), /--tunnel quick/);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stdout, /公网已连通/);
    assert.match(result.stderr, /官方登录/);
  });
}
