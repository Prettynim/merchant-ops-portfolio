/**
 * electron-main.js
 *
 * Electron entry point for the Merchant Issue Detection Tool Hub desktop app.
 *
 * Flow:
 *   1. Require the compiled hub server → starts HTTP on port 3336
 *   2. Poll until port is ready (up to 15 s)
 *   3. Open a BrowserWindow on https://example.invalid
 *   4. Quit cleanly on window close
 *
 * Build:  npm run build:server
 * Run:    npm run electron
 * Dist:   npm run dist
 */

const { app, BrowserWindow, shell, Menu } = require("electron");
const path = require("path");
const http = require("http");

const PORT = 3336;
let win;

// Suppress the hub's auto browser-open — we open it ourselves as a BrowserWindow
process.env.ELECTRON_RUN = "1";
require(path.join(__dirname, "dist-server", "tools", "hub-server.js"));

// ── Wait for the HTTP server to accept connections ────────────────────────────
function waitForServer(cb, attempts = 0) {
  const req = http.get(`https://example.invalid`, res => {
    res.resume();
    cb();
  });
  req.on("error", () => {
    if (attempts < 30) {
      setTimeout(() => waitForServer(cb, attempts + 1), 500);
    } else {
      console.error("Hub server failed to start after 15 s");
    }
  });
  req.setTimeout(500, () => req.destroy());
}

// ── Create the main window ────────────────────────────────────────────────────
function createWindow() {
  win = new BrowserWindow({
    width:            1440,
    height:           940,
    minWidth:         1024,
    minHeight:        640,
    title:            "Merchant Issue Detection Tool Hub",
    backgroundColor:  "#0d1117",
    webPreferences: {
      nodeIntegration:  false,
      contextIsolation: true,
    },
  });

  Menu.setApplicationMenu(null);

  waitForServer(() => {
    win.loadURL(`https://example.invalid`);
  });

  // Open external links in the system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://example.invalid")) return { action: "allow" };
    shell.openExternal(url);
    return { action: "deny" };
  });

  win.on("closed", () => { win = null; });
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
app.on("activate", () => { if (!win) createWindow(); });
