#!/usr/bin/env node
/**
 * tools/package-hub.js — build a hand-over ZIP of the Merchant Issue Detection hub (2026-12-10, ops:
 * "I provide a demo and they can run it and test it — I do not want to share my GitHub link").
 *
 *   npm run package   →   dist/YYYY-MM-DD_Merchant-Issue-Detection.zip
 *
 * What goes in: the TRACKED files (`git ls-files` — so every gitignored ledger, snapshot, report,
 * session and screenshot is out by construction) minus the dev / personal material below, plus
 * SETUP.cmd · START.cmd · hub.env · START-HERE.txt · VERSION.txt.
 * What never goes in: .git (no repo link, no history), tools/data/* (ledgers, merchant snapshots),
 * the Shopify admin credentials file (shipped as an empty list), the Claude / Copilot / Cursor
 * instruction files, the archive, the doc generators.
 *
 * The copy starts with HUB_WRITES=off (portal / Analytics sends answer 403, everything up to Preview /
 * Review works). It lives in hub.env. (The hub starts no pull by itself — the case log's start-up
 * pull was retired on 2026-12-11.)
 *
 * Before zipping, every staged text file is scanned for a password / secret field with a value, an
 * e-mail address, and the repo owner's GitHub name; a hit STOPS the build and names the file — a
 * package is never built on a guess that it is clean.
 */
const fs = require("fs");
const path = require("path");
const cp = require("child_process");

const ROOT = path.join(__dirname, "..");
const NAME = "Merchant-Issue-Detection";
/** --portable: also ship Node itself (runtime/) and the installed packages (node_modules/) — unzip and run, nothing to install. */
const PORTABLE = process.argv.includes("--portable");
const day = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();

/** Out of the package (prefix or exact path). */
const EXCLUDE = [
  ".claude/", ".github/", ".vscode/", "archive/", "auth/", "tools/docgen/", "tools/data/",
  "docs/RELEASE-NOTES.md", "docs/rules/", "docs/updates/", "docs/MERCHANTPORTAL-GAPS-AND-HUB.md", "docs/EMAIL-MerchantPortal-Overview.md",
  "tools/md-to-docx.js", "tools/portal-tool-discovery.ts", "tools/package-hub.js",
  "CLAUDE.md", "OPERATING-RULES.md", "README.md", "copilot-instructions.md", ".cursorrules",
  "AUTOMATION_PLAN.md", "scraper.py",
];
/** tests/: only the storefront specs the 🧰 Testing Tools run (the unit suite's fixtures carry
 *  merchant / contact data and are not needed to use the hub). */
const KEEP_TESTS = new Set([
  "tests/helpers.ts", "tests/shopping-agent.spec.ts", "tests/sanity.spec.ts", "tests/chat-presence.spec.ts",
  "tests/screenshot-fallback.spec.ts", "tests/site-accessibility.spec.ts", "tests/merchant-accessibility.spec.ts",
  "tests/screenshot-task.spec.ts",
]);
/** Shipped with safe contents instead of the tracked ones. */
const REPLACE = {
  "test-data/admin-sites.json": "[]\n",          // Shopify admin credentials — never shipped
  "test-data/sites.json": "[]\n",                // filled per run by the Test Runner
};
/** A staged file matching one of these stops the build (allow-listed matches are explained below). */
const LEAKS = [
  { re: /"(password|passwd|secret|token|apiKey|api_key)"\s*:\s*"[^"]+"/i, what: "a secret field with a value" },
  { re: /[A-Za-z0-9._%+-]+@(?!example\.com|anthropic\.com)[A-Za-z0-9.-]+\.(com|net|org|io)\b/, what: "an e-mail address" },
  { re: /prettynim/i, what: "the repo owner's GitHub name" },
];
/** Files whose matches are known and harmless (npm metadata sponsors / author e-mails in the lock file). */
const LEAK_ALLOW = new Set(["package-lock.json"]);

function main() {
  const tracked = cp.execSync("git ls-files", { cwd: ROOT, encoding: "utf8" }).split(/\r?\n/).filter(Boolean);
  const files = tracked.filter(f => !EXCLUDE.some(x => x.endsWith("/") ? f.startsWith(x) : f === x))
                       .filter(f => !f.startsWith("tests/") || KEEP_TESTS.has(f));
  const stageRoot = path.join(ROOT, "dist", "package-stage");
  const stage = path.join(stageRoot, NAME);
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });

  for (const f of files) {
    const dst = path.join(stage, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (REPLACE[f] !== undefined) fs.writeFileSync(dst, REPLACE[f]);
    else fs.copyFileSync(path.join(ROOT, f), dst);
  }
  // Bundled AFTER the leak scan below (third-party files): see PORTABLE.
  fs.mkdirSync(path.join(stage, "tools", "data"), { recursive: true });
  fs.writeFileSync(path.join(stage, "tools", "data", ".gitkeep"), "");

  // package.json: no author / repository fields in a hand-over copy.
  const pj = JSON.parse(fs.readFileSync(path.join(stage, "package.json"), "utf8"));
  delete pj.author; delete pj.repository; delete pj.bugs; delete pj.homepage;
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(pj, null, 2) + "\n");

  let commit = "unknown";
  try { commit = cp.execSync("git rev-parse --short HEAD", { cwd: ROOT, encoding: "utf8" }).trim(); } catch { /* not a repo */ }
  for (const [name, body] of Object.entries(extras(commit))) fs.writeFileSync(path.join(stage, name), body.replace(/\r?\n/g, "\r\n"));

  // Leak scan — every staged text file.
  const hits = [];
  for (const f of walk(stage)) {
    const rel = path.relative(stage, f).replace(/\\/g, "/");
    if (LEAK_ALLOW.has(rel) || /\.(png|jpg|ico|zip|xlsx|docx)$/i.test(rel)) continue;
    const txt = fs.readFileSync(f, "utf8");
    for (const l of LEAKS) { const m = l.re.exec(txt); if (m) hits.push(`${rel}: ${l.what} (${m[0].slice(0, 40)}…)`); }
  }
  if (hits.length) {
    console.error("\n  PACKAGE NOT BUILT — possible leaks:\n  " + hits.join("\n  ") + "\n  Fix the file or add it to EXCLUDE / REPLACE in tools/package-hub.js.\n");
    process.exit(1);
  }

  // Portable: Node's own install folder (node.exe + npm / npx, which the Test Runner spawns) and the packages this
  // checkout already installed. Third-party files, so they are copied after the leak scan, never scanned.
  if (PORTABLE) {
    const nodeDir = path.dirname(process.execPath);
    fs.cpSync(nodeDir, path.join(stage, "runtime"), { recursive: true, filter: src => !/[\\/]node_modules[\\/]corepack([\\/]|$)/i.test(src) });
    fs.cpSync(path.join(ROOT, "node_modules"), path.join(stage, "node_modules"), { recursive: true, dereference: true,
      filter: src => !/[\\/]\.cache([\\/]|$)/.test(src) });
    console.log(`  + runtime/ (Node ${process.version}) and node_modules/ bundled`);
  }

  const zip = path.join(ROOT, "dist", `${day}_${NAME}${PORTABLE ? "-portable" : ""}.zip`);
  fs.rmSync(zip, { force: true });
  cp.execFileSync("powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${stage}' -DestinationPath '${zip}' -Force`], { stdio: "inherit" });
  fs.rmSync(stageRoot, { recursive: true, force: true });
  const kb = Math.round(fs.statSync(zip).size / 1024);
  console.log(`\n  ✔ ${path.relative(ROOT, zip)}  (${kb} KB · ${files.length} files + ${Object.keys(extras(commit)).length} hand-over files · commit ${commit})`);
  console.log("  Excluded: .git, tools/data, credentials, dev/AI instruction files, archive. Writes start OFF (hub.env).");
  console.log(`  ${PORTABLE ? "Portable: unzip → START.cmd (real MerchantPortal) or START-DEMO.cmd (sample data). No install." : "Needs Node 18+: SETUP.cmd once, then START.cmd / START-DEMO.cmd."}\n`);
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}

function extras(commit) {
  return {
    "VERSION.txt": `Merchant Issue Detection hub\nBuilt ${day} from ${commit}\n`,

    "hub.env": `# Merchant Issue Detection — settings read by START.cmd and START-DEMO.cmd. One KEY=value per line; # starts a comment.

# Portal / Analytics WRITES. off = everything works up to Preview and Review, but nothing is sent
# (retrigger, status move, pre-onboarding upload/submit, off-waitlist email, webhook register,
# Merchant Fixer write runs all answer "WRITES ARE OFF"). Change to on ONLY when you mean to work for real.
HUB_WRITES=off

# Port the hub listens on (open https://example.invalid<port>). START-DEMO.cmd uses 3337 so both can run at once.
HUB_PORT=3336

# Working as a TEAM (several operators, one shared OneDrive folder — see START-HERE.txt). Leave both commented out to
# work alone on this PC. HUB_OPERATOR is your name: your sends are written to your own files and shown as yours.
# HUB_DATA_DIR=C:\Users\<you>\OneDrive - <Company>\Merchant-Issue-Data
# HUB_OPERATOR=<your name>
`,

    "SETUP.cmd": `@echo off
setlocal
cd /d "%~dp0"
title Merchant Issue Detection - setup
echo.
echo  === Merchant Issue Detection - one-time setup ===
echo.
if exist runtime\\node.exe (
  rem Portable copy: Node and the packages are already here. Only the storefront-test browser is left.
  set "PATH=%~dp0runtime;%PATH%"
  echo  Portable copy - nothing to install except the browser for the Testing Tools ^(optional, ~650 MB^).
  echo  [1/1] Installing the test browser...
  call npx playwright install chromium
  echo.
  echo  Done. Double-click START.cmd or START-DEMO.cmd.
  pause & exit /b 0
)
where node >nul 2>nul
if errorlevel 1 (
  echo  Node.js is not installed. Install the LTS version from https://example.invalid  then run SETUP.cmd again.
  start "" https://example.invalid
  pause & exit /b 1
)
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODEMAJOR=%%v
if %NODEMAJOR% LSS 18 (
  echo  Node.js 18 or newer is needed. Install the LTS version from https://example.invalid
  pause & exit /b 1
)
echo  [1/2] Installing packages (a few minutes the first time)...
call npm install --no-audit --no-fund
if errorlevel 1 ( echo. & echo  npm install failed - see the messages above. & pause & exit /b 1 )
echo  [2/2] Installing the test browser (used by the storefront checks)...
call npx playwright install chromium
echo.
echo  Setup done. Double-click START.cmd to open the hub.
echo.
pause
`,

    "START.cmd": `@echo off
setlocal
cd /d "%~dp0"
title Merchant Issue Detection
if exist runtime\\node.exe set "PATH=%~dp0runtime;%PATH%"
if not exist node_modules ( echo  Run SETUP.cmd first. & pause & exit /b 1 )
for /f "usebackq eol=# tokens=1,* delims==" %%a in ("hub.env") do if not "%%a"=="" set "%%a=%%b"
echo.
echo  Writes: %HUB_WRITES%   (change in hub.env)
echo  Opening https://example.invalid  -  keep this window open; close it to stop the hub.
echo.
call npm run hub
pause
`,

    "START-DEMO.cmd": `@echo off
setlocal
cd /d "%~dp0"
title Merchant Issue Detection - SAMPLE DATA
if exist runtime\\node.exe set "PATH=%~dp0runtime;%PATH%"
if not exist node_modules ( echo  Run SETUP.cmd first. & pause & exit /b 1 )
for /f "usebackq eol=# tokens=1,* delims==" %%a in ("hub.env") do if not "%%a"=="" set "%%a=%%b"
set HUB_DEMO=1
set HUB_PORT=3337
echo.
echo  SAMPLE DATA - a made-up MerchantPortal portal. No sign-in needed; nothing reaches MerchantPortal or Analytics.
echo  Fixes change the sample only. Its files go to %%LOCALAPPDATA%%\\Merchant-Issue-Detection\\demo (never mixed with real data).
echo  Opening https://example.invalid  -  keep this window open; close it to stop.
echo.
call npm run hub
pause
`,

    "START-HERE.txt": `MERCHANT ISSUE DETECTION — START HERE
=====================================

What it is
  A local web tool that reads MerchantPortal (the onboarding portal) and shows which merchants are blocked,
  why, and what to do next. It runs on YOUR computer, in your browser, with YOUR MerchantPortal sign-in.

Just want to look around? (no sign-in)
  Double-click START-DEMO.cmd. It opens the hub on SAMPLE DATA at https://example.invalid a made-up portal with
  invented merchants and one of every kind of problem. Run a pull, open any merchant, review a fix and send it —
  the sample changes, nothing real is touched. Restarting starts the sample over.

Two views
  The new view opens at /. "Classic view" (top right) opens the previous page at /classic; "New view" there
  comes back. Same data, same server — use whichever you prefer.

Working as a team (several operators at once)
  The data can live in ONE shared OneDrive folder that every operator syncs. No server is needed.
  1. The folder owner shares it (Share -> specific people -> Can edit). Each operator opens the link ->
     "Add shortcut to My files", then right-clicks the folder -> "Always keep on this device".
  2. In hub.env, set HUB_DATA_DIR to your synced folder and HUB_OPERATOR to your name. Restart START.cmd.
  3. The top of the page says "Shared team folder — you are <name>".
  How it stays safe:
  - Each person writes only their own files; the tool reads everyone's. The "already sent" records and the
    daily Shopify send limit are for the whole team.
  - Each workflow (MCP · Processing/Merchant Testing BA · Waitlisted · Pending Analysis · Merchant emails ·
    Off-waitlist) is worked by one person at a time. Others can look; sends tell you who has it.
  - Each merchant belongs to one workflow, so two people never send for the same merchant.

You need (for real data)
  - Windows 10/11, Google Chrome, and MerchantPortal access (Analytics access for the email tabs)
  - The PORTABLE copy has Node and its packages inside (runtime\\, node_modules\\): nothing to install.
    Otherwise Node.js 18 or newer (SETUP.cmd sends you to https://example.invalid if it is missing)
  - The 🧰 Testing Tools (Screenshot, Test Runner, Accessibility) need a test browser: SETUP.cmd installs it

First time (5 minutes)
  1. Unzip this folder somewhere you keep tools, e.g. Documents\\Merchant-Issue-Detection
     (not inside the zip, not in Downloads' temp preview).
  2. Double-click SETUP.cmd and wait for "Setup done" (portable copy: only needed for the Testing Tools).

Every time
  1. Double-click START.cmd. The hub opens at https://example.invalid — keep the black window open.
  2. On the MCP tab press "Launch Chrome" (or open the debug Chrome when asked) and sign in to MerchantPortal
     in THAT Chrome window once. The hub reads the portal through it.
  3. MCP tab → All Details → pick "MCP Only" → Run. A full pull takes ~7 minutes; then Overview,
     Today and the workbook fill in.

Writes are OFF in this copy
  You can pull, check, Preview and open the 🔍 Review panel for every fix — but nothing is sent to
  MerchantPortal or Analytics. The page shows a "DEMO COPY — writes are OFF" banner. To work for real, open
  hub.env in Notepad, set HUB_WRITES=on, save, close the black window and START.cmd again. Even then
  every send needs its own Review + confirm, exactly as for the owner.

Your data stays on your computer
  Ledgers, snapshots and history are written to tools\\data\\ in this folder. Nothing is uploaded.

Stop the hub
  Close the black window (or press Ctrl+C in it).

Trouble
  - "Run SETUP.cmd first"       → run SETUP.cmd.
  - Port already in use          → change HUB_PORT in hub.env (e.g. 3399) and open that port.
  - Pull says "sign in"          → sign in to MerchantPortal in the debug Chrome window the hub opened.
`,
  };
}

main();
