/**
 * tools/pack.js
 *
 * Standalone packaging script — wraps @electron/packager and zips the output.
 * Does NOT use electron-builder, which requires symlink privilege on Windows.
 *
 * Usage: node tools/pack.js
 */

const { packager } = require("@electron/packager");
const path     = require("path");
const fs       = require("fs");
const zlib     = require("zlib");

const ROOT    = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "dist-electron");
const APP_DIR = path.join(OUT_DIR, "Merchant Issue Detection Tool Hub-win32-x64");
const ZIP_OUT = path.join(OUT_DIR, "MerchantIssueDetectionToolHub-win-x64.zip");

// Files to include (packager uses ignore as regex)
const IGNORE = [
  /node_modules[\\/](electron-builder|electron-builder-squirrel-windows|@electron-forge|@electron\/rebuild)/,
  /node_modules[\\/](@playwright[\\/]test|typescript|ts-node)/,
  /\.git/,
  /test-results/,
  /reports/,
  /screenshots/,
  /dist-electron/,
  /tools[\\/]tsconfig/,
  /\.spec\.ts$/,
  /playwright\.config/,
];

// ── Copy a directory recursively (sync) ──────────────────────────────────────
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

(async () => {
  console.log("\n  Packaging Merchant Issue Detection Tool Hub for Windows x64…\n");

  // ── Pre-package: mirror runtime assets into dist-server so compiled JS ──────
  // hub-server.js resolves PUBLIC and DATA relative to __dirname (dist-server/tools/)
  console.log("  Copying runtime assets into dist-server…");
  copyDir(path.join(ROOT, "tools",      "public"), path.join(ROOT, "dist-server", "tools", "public"));
  copyDir(path.join(ROOT, "tools",      "data"),   path.join(ROOT, "dist-server", "tools", "data"));
  copyDir(path.join(ROOT, "test-data"),            path.join(ROOT, "dist-server", "test-data"));
  console.log("  ✔ Assets copied\n");

  const appPaths = await packager({
    dir:          ROOT,
    name:         "Merchant Issue Detection Tool Hub",
    platform:     "win32",
    arch:         "x64",
    out:          OUT_DIR,
    overwrite:    true,
    icon:         path.join(ROOT, "tools", "public", "icon.ico"),
    appVersion:   "1.0.0",
    appCopyright: "Young Min Kim —  Shopping Agent",
    ignore:       IGNORE,
  });

  console.log(`  ✔ Packaged → ${appPaths[0]}\n`);

  // Zip the output folder
  console.log(`  Compressing → ${ZIP_OUT} …`);
  await zipDir(APP_DIR, ZIP_OUT);
  console.log(`  ✔ ZIP ready → ${ZIP_OUT}\n`);
  console.log(`  Share MerchantIssueDetectionToolHub-win-x64.zip with your team.\n`);
  console.log(`  Recipient: unzip → run "Merchant Issue Detection Tool Hub.exe"\n`);
})().catch(e => { console.error(e); process.exit(1); });

// ── Simple recursive zip using built-in Node.js + zlib ────────────────────────
// Uses the ZIP local-file format (store compression for speed; no deflate dependency)

async function zipDir(srcDir, destZip) {
  const entries = [];
  collectFiles(srcDir, srcDir, entries);

  const out     = fs.createWriteStream(destZip);
  const centralDir = [];
  let   offset  = 0;

  for (const { rel, abs } of entries) {
    const data    = fs.readFileSync(abs);
    const name    = Buffer.from(rel.replace(/\\/g, "/"));
    const crc     = crc32(data);
    const local   = buildLocalHeader(name, data.length, crc);

    centralDir.push({ name, size: data.length, crc, offset });
    offset += local.length + data.length;

    await write(out, local);
    await write(out, data);
  }

  // Central directory
  let cdOffset = offset;
  for (const e of centralDir) {
    const cd = buildCentralHeader(e.name, e.size, e.crc, e.offset);
    await write(out, cd);
    offset += cd.length;
  }

  // End of central directory record
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralDir.length, 8);
  eocd.writeUInt16LE(centralDir.length, 10);
  eocd.writeUInt32LE(offset - cdOffset, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  await write(out, eocd);

  return new Promise(r => out.end(r));
}

function collectFiles(base, dir, list) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) collectFiles(base, abs, list);
    else list.push({ abs, rel: path.relative(base, abs) });
  }
}

function buildLocalHeader(name, size, crc) {
  const h = Buffer.alloc(30 + name.length);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);   // version needed
  h.writeUInt16LE(0, 6);    // flags
  h.writeUInt16LE(0, 8);    // compression: store
  h.writeUInt16LE(0, 10); h.writeUInt16LE(0, 12); // time/date
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(size, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(name.length, 26);
  h.writeUInt16LE(0, 28);
  name.copy(h, 30);
  return h;
}

function buildCentralHeader(name, size, crc, offset) {
  const h = Buffer.alloc(46 + name.length);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6);
  h.writeUInt16LE(0, 8);
  h.writeUInt16LE(0, 10); h.writeUInt16LE(0, 12); h.writeUInt16LE(0, 14);
  h.writeUInt32LE(crc, 16);
  h.writeUInt32LE(size, 20);
  h.writeUInt32LE(size, 24);
  h.writeUInt16LE(name.length, 28);
  h.writeUInt16LE(0, 30); h.writeUInt16LE(0, 32); h.writeUInt16LE(0, 34); h.writeUInt16LE(0, 36);
  h.writeUInt32LE(0, 38); h.writeUInt32LE(offset, 42);
  name.copy(h, 46);
  return h;
}

function write(stream, buf) {
  return new Promise((res, rej) => stream.write(buf, e => e ? rej(e) : res()));
}

function crc32(buf) {
  const table = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c;
    }
    return t;
  })();
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
