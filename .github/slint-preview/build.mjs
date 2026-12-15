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
    snapshots: args.snapshots ? JSON.parse(readFileSync(args.snapshots, "utf8")) : {},
};

// `<` escaped so nothing in a source can close the script element it sits in.
const json = (value) => JSON.stringify(value).replace(/</g, "\\u003c");
const html = readFileSync(path.join(here, "template.html"), "utf8")
    .replace("@DATA@", () => json(data))
    .replace("@GLUE@", () => glue.toString("base64"))
    .replace("@WASM@", () => (remote ? "" : gzipSync(wasm, { level: 9 }).toString("base64")));

writeFileSync(args.out, html);
const mib = (Buffer.byteLength(html) / 1024 / 1024).toFixed(2);
console.log(`${args.out}: ${previews.length} preview(s) of ${changes.length} changed file(s), ${mib} MiB`);
if (Buffer.byteLength(html) > 16 * 1024 * 1024) {
    console.error("The page is over the 16 MiB a pull request artifact may hold.");
    process.exit(1);
}
