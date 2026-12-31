/**
 * tools/free-hub-port.js
 *
 * Frees the port the hub is about to listen on, before `npm run hub` starts it.
 * The port is resolved with the SAME rule as tools/hub-server.ts:
 * HUB_PORT, else 3336.
 *
 * Why: the hub script used to run `kill-port 3336` unconditionally, so starting a
 * second instance with HUB_PORT=3399 (e.g. to test another copy) killed the
 * everyday hub on 3336 first.
 */
const { spawnSync } = require("child_process");

// Same resolution as hub-server.ts's PORT.
require("./load-env");   // hub.env may set HUB_PORT
const port = Number(process.env.HUB_PORT) || 3336;

// kill-port via npx, as before; only the port number changed.
const r = spawnSync("npx", ["--yes", "kill-port", String(port)], { stdio: "inherit", shell: true });
process.exit(r.status ?? 1);
