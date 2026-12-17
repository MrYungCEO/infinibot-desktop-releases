/**
 * Windows old -> new in-app update, for real: an INSTALLED older InfiniBot
 * checks a feed, downloads, backs up, installs and comes back by itself.
 * Everything lives on a throwaway CI machine; profile content is synthetic.
 *
 *   IB_UPD_APP        installed InfiniBot.exe
 *   IB_UPD_SCENARIO   fresh | large | churn | locked (see seed())
 *   IB_UPD_CANDIDATE  installer to serve from a local feed; unset = the real feed
 *   IB_UPD_VERSION    version the local feed announces / the version expected afterwards
 *   IB_UPD_INSTALLED  version expected on disk afterwards (default IB_UPD_VERSION)
 *   IB_UPD_FLAKY=1    local feed cuts the first two installer downloads half way
 *   IB_UPD_RETRY=1    on an error state, use the in-app retry (new updaters only)
 */
import { _electron } from "playwright";
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const OUT = path.resolve("out-update");
fs.mkdirSync(OUT, { recursive: true });
const APP = process.env.IB_UPD_APP;
const SCENARIO = process.env.IB_UPD_SCENARIO || "fresh";
const CANDIDATE = process.env.IB_UPD_CANDIDATE || "";
const t0 = Date.now();
const facts = { scenario: SCENARIO, feed: CANDIDATE ? "local" : "real", states: [], dialogs: [], requests: [] };
const secs = () => Math.round((Date.now() - t0) / 1000);
const log = (...a) => console.log(`[upd +${secs()}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = () => fs.writeFileSync(path.join(OUT, "result.json"), JSON.stringify(facts, null, 2));
const ps = (cmd) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], { encoding: "utf8" }).trim();
const exeVersion = () => {
  try { return ps(`(Get-Item '${APP}').VersionInfo.ProductVersion`).replace(/\.0$/, ""); } catch { return null; }
};
async function until(fn, ms, step = 1000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(step)) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
  }
  return null;
}
const sha = (f, alg = "sha256", enc = "hex") => {
  const h = crypto.createHash(alg), fd = fs.openSync(f, "r"), b = Buffer.alloc(1 << 20);
  for (let n; (n = fs.readSync(fd, b, 0, b.length, null)) > 0; ) h.update(b.subarray(0, n));
  fs.closeSync(fd);
  return h.digest(enc);
};

// The local feed offers nothing new until the user data is in place; a fast
// machine otherwise updates during first boot, before there is data to keep.
let feedOpen = false;
async function localFeed() {
  const size = fs.statSync(CANDIDATE).size, sum = sha(CANDIDATE, "sha512", "base64"), name = "InfiniBot-Setup-x64.exe";
  let cuts = process.env.IB_UPD_FLAKY === "1" ? 2 : 0;
  const yml = () => `version: ${feedOpen ? process.env.IB_UPD_VERSION : facts.before}\nfiles:\n  - url: ${name}\n    sha512: ${sum}\n    size: ${size}\npath: ${name}\nsha512: ${sum}\nreleaseDate: '${new Date().toISOString()}'\n`;
  const srv = http.createServer((req, res) => {
    facts.requests.push(`+${secs()}s ${req.method} ${req.url.split("?")[0]}`);
    if (req.url.includes("latest.yml")) return void res.end(yml());
    if (!req.url.includes(name)) return void res.writeHead(404).end();
    res.writeHead(200, { "content-length": size });
    if (cuts > 0) {
      cuts--;
      const s = fs.createReadStream(CANDIDATE, { end: Math.floor(size / 2) });
      s.pipe(res, { end: false });
      s.on("end", () => setTimeout(() => res.destroy(), 200));
    } else fs.createReadStream(CANDIDATE).pipe(res);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(path.dirname(APP), "resources", "app-update.yml"),
    `provider: generic\nurl: http://127.0.0.1:${srv.address().port}\nchannel: latest\nupdaterCacheDirName: infinibot-desktop-updater\n`);
  return srv;
}

const helpers = [];
/** Synthetic user data next to what the app made itself. Returns {relpath: sha256}. */
async function seed(state) {
  const want = {};
  const put = (rel, body) => {
    const f = path.join(state, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    want[rel] = crypto.createHash("sha256").update(body).digest("hex");
  };
  put("memory/gate-note.md", "# kept across the update\n");
  if (SCENARIO === "fresh") return want;
  for (let i = 0; i < 12000; i++)
    put(`agents/a${i % 40}/sessions/s${i}.jsonl`, `{"role":"user","n":${i},"text":"${crypto.randomBytes(i % 97 === 0 ? 60000 : 4000).toString("base64")}"}\n`);
  for (let i = 0; i < 3; i++) put(`plugin-data/gate/blob${i}.bin`, crypto.randomBytes(150 << 20));
  put(`reports/${"long-folder-name-".repeat(6)}/${"another-long-name-".repeat(6)}/${"deep-".repeat(20)}report.md`, "long path\n");
  const helper = (src) => {
    const f = path.join(OUT, `helper${helpers.length}.mjs`);
    fs.writeFileSync(f, src);
    const p = spawn(process.execPath, [f, state], { stdio: "inherit" });
    helpers.push(p);
  };
  // A database another process keeps open and writes to (WAL), as the gateway's plugins do.
  helper(`import { DatabaseSync } from "node:sqlite"; import fs from "node:fs"; import path from "node:path";
    const d = path.join(process.argv[2], "plugin-data/gate"); fs.mkdirSync(d, { recursive: true });
    const db = new DatabaseSync(path.join(d, "live.sqlite")); db.exec("pragma journal_mode=wal; create table if not exists t(a)");
    const s = db.prepare("insert into t values(?)"); setInterval(() => s.run("x".repeat(2000)), 20);`);
  if (SCENARIO === "churn")
    // temp-file + rename writes and short-lived files: what a busy agent run does to the state dir.
    helper(`import fs from "node:fs"; import path from "node:path";
      const d = path.join(process.argv[2], "agents/zz-live/sessions"); fs.mkdirSync(d, { recursive: true }); let n = 0;
      setInterval(() => { const t = path.join(d, "run-" + n++ + ".tmp"); fs.writeFileSync(t, "x".repeat(3000));
        if (n % 2) fs.rename(t, path.join(d, "index.json"), () => {}); else setTimeout(() => fs.rm(t, () => {}), 400); }, 40);`);
  if (SCENARIO === "locked") {
    put("plugin-data/gate/in-use.dat", "held open exclusively by another program\n");
    const f = path.join(state, "plugin-data/gate/in-use.dat");
    const hold = Number(process.env.IB_UPD_LOCK_SECS || 86400);
    helpers.push(spawn("powershell.exe", ["-NoProfile", "-Command", `$h=[IO.File]::Open('${f}','Open','ReadWrite','None'); Start-Sleep ${hold}; $h.Close()`], { stdio: "ignore" }));
    await sleep(3000);
  }
  return want;
}

async function main() {
  facts.before = exeVersion();
  const feedFile = path.join(path.dirname(APP), "resources", "app-update.yml");
  const stamp = () => { try { return fs.readFileSync(feedFile, "utf8").includes("127.0.0.1"); } catch { return true; } };
  log(`installed ${facts.before}, scenario ${SCENARIO}, feed ${facts.feed}`);
  const srv = CANDIDATE ? await localFeed() : null;
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^IB_|TOKEN|SECRET/i.test(k)) delete env[k];
  const app = await _electron.launch({ executablePath: APP, args: [], env, timeout: 180_000 });
  let mainLog = "";
  app.process().stdout?.on("data", (d) => (mainLog += d));
  app.process().stderr?.on("data", (d) => (mainLog += d));
  const exited = new Promise((r) => app.process().once("exit", r)).then((c) => { facts.exit = { code: c, at: secs() }; return true; });
  await app.evaluate(({ shell, dialog }) => {
    globalThis.__g = { external: [], dialogs: [] };
    shell.openExternal = async (u) => { globalThis.__g.external.push(u); };
    // The only clicks a user makes: "Restart now" on the ready dialog, "Not now" on a failure.
    dialog.showMessageBox = async (...a) => { const o = a.at(-1); globalThis.__g.dialogs.push([o.title, o.message, o.detail].join(" | ")); console.log("[dialog]", o.title, "|", o.message, "|", o.detail); return { response: /ready/.test(o.title) ? 0 : (o.cancelId ?? 0) }; };
  });
  facts.userData = await app.evaluate(({ app: a }) => a.getPath("userData"));
  let gone = false;
  void exited.then(() => (gone = true));
  const page = await app.firstWindow();
  await page.locator("#fr-go").waitFor({ timeout: 90_000 });
  const state = (await page.locator("#fr-dir").textContent()).trim().replace(/^~/, os.homedir());
  facts.stateDir = state;
  await page.locator("#fr-go").click();
  const want = {};
  // A fast old updater may download and restart before the first gateway boot ends.
  await Promise.race([page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\//, { timeout: 600_000 }).catch(async (e) => {
    // The window closes a moment before the process does.
    await Promise.race([exited, sleep(60_000)]);
    if (!gone) throw e;
  }), exited]);
  await sleep(1000);
  const gw = gone ? null : new URL(page.url()).origin;
  log(gone ? "app already left to install" : "gateway up", gw ?? "", "state", state);
  if (!gone) Object.assign(want, await seed(state));
  facts.seeded = Object.keys(want).length;
  log(`seeded ${facts.seeded} files`);
  feedOpen = true;
  save();

  // The app checks by itself 30 s after launch; ask too, so a slow seed can't hide it.
  const bridge = (fn) => page.evaluate(async (f) => { const u = window.desktopUpdater; return u?.[f] ? await u[f]() : null; }, fn);
  if (!gone) void bridge("check").catch(() => {});
  const asked = Date.now();
  let askedAgain = !CANDIDATE;
  let last = "", retries = 0;
  for (const end = Date.now() + 25 * 60_000; !gone && Date.now() < end; await sleep(700)) {
    const s = await Promise.race([bridge("getState").catch(() => null), sleep(5000)]);
    if (!s) continue;
    // The app's own first check may have been in flight when the feed opened.
    if (!askedAgain && Date.now() - asked > 20_000 && /idle|not-available|up-to-date/.test(s.status)) { askedAgain = true; void bridge("check").catch(() => {}); }
    const key = [s.status, s.stage ?? "", s.backingUp ? "backing-up" : "", s.error ?? ""].join(" ").trim();
    if (key !== last) { last = key; facts.states.push({ at: secs(), status: s.status, backingUp: !!s.backingUp, stage: s.stage, version: s.version, error: s.error, reason: s.reason }); log("state:", key); save(); }
    if (s.status === "error") {
      await page.screenshot({ path: path.join(OUT, `error-${retries}.png`) }).catch(() => {});
      if (process.env.IB_UPD_RETRY !== "1" || retries >= 3) break;
      // As a person would: the card has to come up in the window, and its main
      // button has to restart the step. The gateway may still be starting again.
      retries++;
      const button = page.getByRole("button", { name: "Try again" }).first();
      const t = Date.now();
      await button.waitFor({ timeout: 180_000 });
      facts.retryButton = { after: Math.round((Date.now() - t) / 1000), text: (await page.locator("body").innerText()).match(/[^\n]*didn't finish[^]{0,240}/)?.[0] ?? null };
      await page.screenshot({ path: path.join(OUT, `error-card-${retries}.png`) });
      log("Try again visible after", facts.retryButton.after, "s; clicking it");
      await button.click();
      last = "";
      await sleep(1500);
    }
  }
  if (!gone) {
    const g = await app.evaluate(() => globalThis.__g).catch(() => null);
    if (g) { facts.dialogs = g.dialogs; facts.external = g.external; }
  }
  facts.retries = retries;
  for (const h of helpers) h.kill();
  if (gone) {
    facts.after = await until(() => (CANDIDATE ? !stamp() : exeVersion() !== facts.before) && !ps("(Get-Process | Where-Object { $_.Name -match 'InfiniBot-Setup|installer' } | Measure-Object).Count").match(/[1-9]/) && exeVersion(), 15 * 60_000, 4000) ?? exeVersion();
    log("installed version now", facts.after);
    facts.relaunched = !!(await until(() => gw ? fetch(gw).then((r) => r.status < 500) : Number(ps("(Get-Process InfiniBot -ErrorAction SilentlyContinue | Measure-Object).Count")) > 0, 5 * 60_000, 3000));
    log("app and gateway back by themselves:", facts.relaunched);
  } else facts.after = exeVersion();

  const bad = Object.entries(want).filter(([rel, h]) => { try { return sha(path.join(state, rel)) !== h; } catch { return true; } }).map(([r]) => r);
  facts.data = { checked: Object.keys(want).length, damaged: bad.slice(0, 10), damagedCount: bad.length };
  const root = `${state}-backups`;
  facts.backups = (fs.existsSync(root) ? fs.readdirSync(root) : []).map((d) => {
    try { const { files, ...m } = JSON.parse(fs.readFileSync(path.join(root, d, "manifest.json"), "utf8")); return { id: m.id, appVersion: m.appVersion, targetVersion: m.targetVersion, fileCount: m.fileCount, bytes: m.archive.bytes, skipped: m.skipped.slice(0, 5), holdsSeed: Object.entries(want).every(([r, h]) => files.find((f) => f.path === r)?.sha256 === h) || undefined }; } catch { return { id: d, manifest: "missing" }; }
  });
  fs.writeFileSync(path.join(OUT, "electron-main.log"), mainLog);
  try { fs.cpSync(path.join(facts.userData, "logs", "updater.log"), path.join(OUT, "updater.log")); } catch { facts.updaterLog = "missing"; }
  // The installer rewrites app-update.yml, so our feed override is gone once it really ran.
  facts.replaced = CANDIDATE ? !stamp() : facts.after !== facts.before;
  // Updaters before 2026.12.13 took no backup.
  const NO_BACKUP_STEP = facts.before.localeCompare("2026.12.13", "en", { numeric: true }) < 0;
  const expectAfter = process.env.IB_UPD_INSTALLED || process.env.IB_UPD_VERSION;
  facts.ok = gone && facts.replaced && facts.relaunched && facts.after === expectAfter && bad.length === 0 && (!CANDIDATE || facts.seeded > 0) && (NO_BACKUP_STEP || facts.backups.some((b) => b.holdsSeed)) && !(facts.external ?? []).length
    && (process.env.IB_UPD_RETRY !== "1" || retries > 0) && (process.env.IB_UPD_FLAKY !== "1" || facts.requests.filter((r) => r.includes(".exe")).length >= 3);
  save();
  console.log("\n===== RESULT\n" + JSON.stringify({ ...facts, userData: undefined }, null, 1));
  console.log("\n===== updater.log\n" + (fs.existsSync(path.join(OUT, "updater.log")) ? fs.readFileSync(path.join(OUT, "updater.log"), "utf8").slice(-5000) : "missing"));
  srv?.close();
  process.exit(facts.ok ? 0 : 1);
}
main().catch((e) => { facts.crash = String(e?.stack || e); save(); console.error(e); process.exit(2); });
