// Builds one self-contained HTML page that renders the Slint components a pull request changes,
// with Slint's wasm interpreter, for publishing as a pull request artifact.
//
//   node build.mjs --base <sha> --head <sha> --out <file> [--snapshots <json>]
//                  (--interpreter-url <url> | --interpreter <dir>)
//
// An artifact is one UTF-8 document of at most 16 MiB and can't carry attached files,
// so every source and image travels inside the page. The interpreter is either loaded
// at runtime from `--interpreter-url`, or inlined from `--interpreter` (about 3.5 MiB).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
    process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
);
const here = path.dirname(fileURLToPath(import.meta.url));
const git = (...a) => execFileSync("git", a, { maxBuffer: 256 * 1024 * 1024 });

const ASSET = /\.(png|jpe?g|gif|svg|webp|ttf|otf)$/i;
const MAX_ASSET_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEWS = 30;

function tree(rev) {
    const files = {};
    const assets = {};
    if (!rev) return { files, assets };
    const names = git("ls-tree", "-r", "-z", "--name-only", rev).toString().split("\0").filter(Boolean);
    let assetBytes = 0;
    for (const name of names) {
        if (name.endsWith(".slint") || name.endsWith("slint-project.json")) {
            files[name] = git("show", `${rev}:${name}`).toString("utf8");
        } else if (ASSET.test(name)) {
            const bytes = git("show", `${rev}:${name}`);
            if (assetBytes + bytes.length > MAX_ASSET_BYTES) continue;
            assetBytes += bytes.length;
            assets[name] = bytes.toString("base64");
        }
    }
    return { files, assets };
}

// Exported components: `export component X` and `component X` named in `export { X, Y as Z }`.
function exportedComponents(source) {
    const stripped = source.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
    const names = [...stripped.matchAll(/\bexport\s+component\s+([A-Za-z_][\w-]*)/g)].map((m) => m[1]);
    for (const m of stripped.matchAll(/\bexport\s*\{([^}]*)\}(?!\s*from)/g)) {
        for (const part of m[1].split(",")) {
            const alias = part.trim().split(/\s+as\s+/).pop()?.trim();
            if (alias && new RegExp(`\\bcomponent\\s+${part.trim().split(/\s+/)[0]}\\b`).test(stripped)) names.push(alias);
        }
    }
    return [...new Set(names)];
}

const mergeBase = git("merge-base", args.base, args.head).toString().trim();
const changes = git("diff", "--name-status", "--no-renames", mergeBase, args.head, "--", "*.slint")
    .toString()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
        const [status, file] = line.split("\t");
        return { status: status[0], file };
    });

const head = tree(args.head);
const base = tree(mergeBase);

const previews = [];
for (const { status, file } of changes) {
    if (status === "D") {
        previews.push({ file, status, component: null });
        continue;
    }
    const after = exportedComponents(head.files[file] ?? "");
    const before = status === "M" ? exportedComponents(base.files[file] ?? "") : [];
    if (after.length === 0) previews.push({ file, status, component: null });
    for (const component of after) {
        previews.push({ file, status: status === "M" && !before.includes(component) ? "A" : status, component });
    }
}
const truncated = previews.length > MAX_PREVIEWS;
previews.splice(MAX_PREVIEWS);

const dir = args.interpreter;
const remote = args["interpreter-url"];
const read = (name) => (remote ? Buffer.alloc(0) : readFileSync(path.join(dir, name)));
const wasm = read("slint_wasm_interpreter_bg.wasm");
const glue = read("slint_wasm_interpreter.js");

const data = {
    interpreter: process.env.SLINT_VERSION ?? "",
    interpreterUrl: remote ?? null,
    repository: process.env.GITHUB_REPOSITORY ?? "",
    base: mergeBase,
    head: args.head,
    previews,
    truncated,
    trees: { base, head },
    ...(args.snapshots ? JSON.parse(readFileSync(args.snapshots, "utf8")) : { snapshots: {}, errors: {} }),
};

const template = readFileSync(path.join(here, "template.html"), "utf8");
const html = args.snapshots ? staticReport() : livePage();
if (args.links) writeFileSync(args.links, linksReport());

// A Markdown artifact, whose links GitHub renders as ordinary links.
function linksReport() {
    const raw = (sha, file) => `https://raw.githubusercontent.com/${data.repository}/${sha}/${file.split("/").map(encodeURIComponent).join("/")}`;
    const pad = (sha, file) => `https://slintpad.com/?load_url=${encodeURIComponent(raw(sha, file))}`;
    const files = [...new Map(data.previews.filter((p) => p.status !== "D").map((p) => [p.file, p])).values()];
    const rows = files.map(({ file, status }) =>
        `| \`${file}\` | ${status === "M" ? `[before](${pad(data.base, file)}) · ` : ""}[after](${pad(data.head, file)}) |`);
    return `Open the changed \`.slint\` files live in SlintPad, at \`${data.head.slice(0, 7)}\`.
SlintPad shows the last component a file exports.

| File | SlintPad |
| --- | --- |
${rows.join("\n")}
`;
}

// The page CI renders the components in, to take the snapshots.
function livePage() {
    // `<` escaped so nothing in a source can close the script element it sits in.
    const json = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
    return template
        .replace("@DATA@", () => json(data))
        .replace("@GLUE@", () => glue.toString("base64"))
        .replace("@WASM@", () => (remote ? "" : gzipSync(wasm, { level: 9 }).toString("base64")));
}

// The page that is published. GitHub's artifact sandbox runs no script, so it is the snapshots,
// with a link to each file in SlintPad, which runs it live from the commit's raw files.
function staticReport() {
    const esc = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const style = template.match(/<style>[\s\S]*?<\/style>/)[0];
    const raw = (sha, file) => `https://raw.githubusercontent.com/${data.repository}/${sha}/${file.split("/").map(encodeURIComponent).join("/")}`;
    const pad = (sha, file) => `https://slintpad.com/?load_url=${encodeURIComponent(raw(sha, file))}`;
    // The viewer's sandbox doesn't follow links, so the URL is also there to copy.
    const link = (sha, file, text) =>
        `<a href="${esc(pad(sha, file))}" target="_blank" rel="noopener">${esc(text)}</a>: <code class="url">${esc(pad(sha, file))}</code>`;
    const cards = data.previews.map((preview, i) => {
        const label = { A: "added", M: "modified", D: "deleted" }[preview.status] ?? preview.status;
        const sides = !preview.component ? [] : preview.status === "M" ? ["base", "head"] : ["head"];
        const panes = sides.map((side) => {
            const snapshot = data.snapshots[`${i}-${side}`];
            const sha = side === "base" ? data.base : data.head;
            const image = snapshot?.startsWith("data:image/png;base64,")
                ? `<img class="snapshot" src="${snapshot}" alt="${esc(preview.component)}">`
                : `<pre class="error">${esc(data.errors[`${i}-${side}`] ?? "Not rendered.")}</pre>`;
            return `<div class="pane"><h3>${side === "base" ? "Before" : "After"}</h3>${image}
                <p class="note">${link(sha, preview.file, "Open live in SlintPad")}</p></div>`;
        });
        const what = preview.component ? `<strong>${esc(preview.component)}</strong>`
            : `<span class="note">${preview.status === "D" ? "file deleted" : "exports no component"}</span>`;
        return `<section class="card"><header><span class="status ${preview.status}">${label}</span>
            <code>${esc(preview.file)}</code>${what}</header>${panes.length ? `<div class="panes">${panes.join("")}</div>` : ""}</section>`;
    });
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Slint preview</title>${style}</head><body>
<h1>Slint preview</h1>
<p class="meta">Components changed at <code>${data.head.slice(0, 7)}</code>, compared with <code>${data.base.slice(0, 7)}</code>,
rendered in CI by the Slint ${esc(data.interpreter)} wasm interpreter. SlintPad shows the last component a file exports.</p>
${cards.join("\n")}
${data.truncated ? `<p class="note">More components changed than this page shows.</p>` : ""}
</body></html>
`;
}

writeFileSync(args.out, html);
const mib = (Buffer.byteLength(html) / 1024 / 1024).toFixed(2);
console.log(`${args.out}: ${previews.length} preview(s) of ${changes.length} changed file(s), ${mib} MiB`);
if (Buffer.byteLength(html) > 16 * 1024 * 1024) {
    console.error("The page is over the 16 MiB a pull request artifact may hold.");
    process.exit(1);
}
