// Loaded before the hub (npm run hub: ts-node -r): reads hub.env at the repo root, if there is one, into the
// environment — the same KEY=value file the hand-over copy's START.cmd reads. A variable already set wins
// (START.cmd / the shell decide first). hub.env is gitignored: it holds a personal folder path and name.
const fs = require("fs"), path = require("path");
const file = path.join(__dirname, "..", "hub.env");
if (fs.existsSync(file)) {
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
    if (process.env[k] === undefined) process.env[k] = v;
  }
}
