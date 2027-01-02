"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

async function bindRegistry(profile, lib) {
  await fs.mkdir(profile, { recursive: true, mode: 0o700 });
  const file = path.join(profile, "library-registry.json");
  let reg = { current: null, roots: {} };
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.roots && typeof parsed.roots === "object") {
      reg = parsed;
    }
  } catch {}
  reg.current = lib.db.id;
  reg.roots[lib.db.id] = {
    root: lib.root,
    secret: lib.secret,
    rev: lib.db.rev,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(file, JSON.stringify(reg, null, 2), { mode: 0o600 });
}

module.exports = { bindRegistry };
