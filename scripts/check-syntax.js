"use strict";
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const files = [
  "server.js",
  "ops.js",
  "vip-client.js",
  "world-systems.js",
  "phone-apps.js",
  "property-app.js",
  "job-app.js",
  "market-app.js"
];
let checked = 0;
for (const file of files) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  new vm.Script(source, { filename: file });
  checked++;
}
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const pattern = /<script\\b([^>]*)>([\\s\\S]*?)<\\/script\\s*>/gi;
let match;
let inline = 0;
while ((match = pattern.exec(html))) {
  const attrs = match[1] || "";
  if (/\\bsrc\\s*=/.test(attrs) || /\\btype\\s*=\\s*["'](?:module|importmap)["']/i.test(attrs)) continue;
  const source = match[2].trim();
  if (!source) continue;
  new vm.Script(source, { filename: "index.html:inline-script-" + (++inline) });
}
console.log("Syntax check passed:", checked, "external JS files and", inline, "classic inline scripts.");
