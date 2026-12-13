import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { SERVICES, linkTarget, setLink } from "@herdr-pocket/update";
import { readWatchdog } from "../src/hostdWatchdog.ts";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const unix = process.platform === "darwin" || process.platform === "linux";
for (const fail of [false, true]) {
  test(
    `independent watchdog survives the installer and ${
      fail ? "restores previous on failed restart" : "confirms a new PID"
    }`,
    { skip: !unix },
    async (t) => {
      // Keep the control socket below Darwin's sockaddr_un limit even with a long CI TMPDIR.
      const root = mkdtempSync(join(tmpdir().length > 64 ? "/tmp" : tmpdir(), "guard-"));
      t.after(() => rmSync(root, { recursive: true, force: true }));
      const config = join(root, "c");
      const bin = join(root, "bin");
      const current = join(root, "releases", "1.0.0");
      const target = join(root, "releases", "1.1.0");
      const oldSrc = join(current, "apps/hostd/src");
      for (const dir of [config, bin, oldSrc, target, join(current, "node_modules/@herdr-pocket")])
        mkdirSync(dir, { recursive: true });
      for (const file of [
        "hostdWatchdog.ts",
        "watchHostUpdate.ts",
        "config.ts",
        "winservice.ts",
        "platform.ts",
        "util.ts",
      ]) {
        cpSync(join(repo, "apps/hostd/src", file), join(oldSrc, file));
      }
      for (const name of ["protocol", "update"]) {
        const dir = join(current, "packages", name);
        cpSync(join(repo, "packages", name, "src"), join(dir, "src"), { recursive: true });
        cpSync(join(repo, "packages", name, "package.json"), join(dir, "package.json"));
        symlinkSync(dir, join(current, "node_modules/@herdr-pocket", name), "dir");
      }
      writeFileSync(join(current, "package.json"), JSON.stringify({ type: "module", version: "1.0.0" }));
      writeFileSync(join(target, "package.json"), JSON.stringify({ type: "module", version: "1.1.0" }));
      setLink(root, "current", "releases/1.0.0");
      const cli = join(root, "current/apps/hostd/src/cli.ts");
      const plist = join(root, "Library/LaunchAgents", `${SERVICES.hostLaunchd}.plist`);
      const unit = join(config, "systemd/user", SERVICES.hostSystemd);
      for (const file of [plist, unit]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, cli);
      }
      const manager = `#!/usr/bin/env node
const fs=require('node:fs'), cp=require('node:child_process');
const args=process.argv.slice(2), root=process.env.HOME;
const n=fs.existsSync(root+'/restarts')?fs.readFileSync(root+'/restarts','utf8').length:0;
const pid=101+n, cli=root+'/current/apps/hostd/src/cli.ts';
if(args.includes('print')) console.log('state = running\\npid = '+pid+'\\narguments = {\\n'+cli+'\\nrun\\n}\\nproperties = keepalive');
else if(args.includes('show')) console.log('MainPID='+pid+'\\nActiveState=active\\nRestart=always\\nExecStart={ argv[]=/bin/node '+cli+' run ; }');
else if(args.includes('--')) {
 const i=args.indexOf('--');
 const child=cp.spawn(args[i+1],args.slice(i+2),{stdio:'ignore',detached:true});
 child.unref();
} else if(args.includes('kickstart')||args.includes('bootstrap')||args.includes('restart')) {
 if(!args.includes('bootstrap')) fs.appendFileSync(root+'/restarts','x');
 if(process.env.FAIL==='1' && fs.readlinkSync(root+'/current')==='releases/1.1.0') process.exitCode=1;
} else if(!args.includes('remove')) process.exitCode=2;
`;
      for (const cmd of ["launchctl", "systemctl", "systemd-run"])
        writeFileSync(join(bin, cmd), manager, { mode: 0o700 });
      const count = () =>
        existsSync(join(root, "restarts")) ? readFileSync(join(root, "restarts"), "utf8").length : 0;
      const server = createServer((sock) =>
        sock.once("data", (chunk) => {
          assert.equal(JSON.parse(chunk.toString()).op, "upgrade-health");
          const version = count() ? linkTarget(root, "current")!.split("/")[1] : "1.0.0";
          sock.end(
            JSON.stringify({
              ok: true,
              pid: 101 + count(),
              deviceId: "fixture",
              version,
              release: `releases/${version}`,
              relayReady: true,
              busy: false,
            }) + "\n",
          );
        }),
      );
      t.after(() => {
        server.close();
      });
      server.listen(join(config, "hostd.sock"));
      await once(server, "listening");
      const installer = join(oldSrc, "install.ts");
      writeFileSync(
        installer,
        `import { armWatchdog } from './hostdWatchdog.ts';
import { setLink } from '@herdr-pocket/update';
const root=process.env.HOME;
await armWatchdog(root, {current:'releases/1.0.0',next:'releases/1.1.0',from:'1.0.0',to:'1.1.0'},
 {ok:true,deviceId:'fixture',pid:101,version:'1.0.0',release:'releases/1.0.0',relayReady:true,busy:false});
setLink(root,'previous','releases/1.0.0');setLink(root,'current','releases/1.1.0');`,
      );
      await run(process.execPath, [installer], {
        cwd: root,
        timeout: 20_000,
        env: {
          HOME: root,
          PATH: `${bin}:${dirname(process.execPath)}`,
          XDG_CONFIG_HOME: config,
          HERDR_POCKET_HOME: config,
          FAIL: fail ? "1" : "0",
        },
      });
      const end = performance.now() + 12_000;
      while (readWatchdog(root)?.status === "armed" && performance.now() < end) await wait(50);
      assert.equal(readWatchdog(root)?.status, fail ? "rolled_back" : "healthy");
      assert.equal(linkTarget(root, "current"), fail ? "releases/1.0.0" : "releases/1.1.0");
      assert.equal(count(), fail ? 2 : 1);
    },
  );
}
