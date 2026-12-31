import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { strToU8, zipSync } from "fflate";

const shell = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>Deferred artwork player</title>
<link rel="stylesheet" href="./assets/deferred-player-v1.css">
</head>
<body>
<div id="root"><main><h1>Deferred artwork player</h1><p>Opening player… If this screen stays open, use a browser that can run extracted local files or open a hosted copy.</p></main></div>
<script src="./assets/deferred-player-v1.js" defer></script>
</body>
</html>`;

let cached: Promise<Uint8Array> | undefined;

export function deferredPublicationPlayerKit() {
  return cached ??= build({
    entryPoints: [fileURLToPath(new URL("../../../web/src/deferred-publication-bootstrap.tsx", import.meta.url))],
    bundle: true, write: false, outdir: "deferred-player-assets", minify: true,
    platform: "browser", format: "iife", jsx: "automatic", conditions: ["development", "browser"],
  }).then(result => {
    const javascript = result.outputFiles.find(file => file.path.endsWith(".js"));
    const stylesheet = result.outputFiles.find(file => file.path.endsWith(".css"));
    if (!javascript || !stylesheet) throw new Error("Deferred player asset build is incomplete.");
    const mtime = new Date(2000, 0, 1);
    return zipSync({
      "index.html": [strToU8(shell), { mtime }],
      "assets/deferred-player-v1.js": [javascript.contents, { mtime }],
      "assets/deferred-player-v1.css": [stylesheet.contents, { mtime }],
    }, { level: 9 });
  }).catch(error => { cached = undefined; throw error; });
}
