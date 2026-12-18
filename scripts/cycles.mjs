import ts from "typescript";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { posix as path } from "node:path";
import { entries } from "./policy.mjs";

const read = (file) => readFileSync(file, "utf8");
const packages = new Map(
  Object.keys(entries).map((id) => {
    const root = "packages/" + id;
    const pkg = JSON.parse(read(root + "/package.json"));
    return [pkg.name, { root, pkg }];
  }),
);
const graphs = {};
function inspect(name, graph) {
  const cycles = [],
    done = new Set(),
    stack = [];
  function visit(file) {
    const start = stack.indexOf(file);
    if (start >= 0) {
      cycles.push([...stack.slice(start), file]);
      return;
    }
    if (done.has(file)) return;
    stack.push(file);
    for (const next of graph.get(file) ?? []) visit(next);
    stack.pop();
    done.add(file);
  }
  for (const file of graph.keys()) visit(file);
  graphs[name] = {
    nodes: graph.size,
    edges: [...graph.values()].reduce((n, x) => n + x.size, 0),
    cycles,
  };
}
const manifests = new Map();
for (const [name, { pkg }] of packages) {
  const deps = {
    ...pkg.dependencies,
    ...pkg.peerDependencies,
    ...pkg.optionalDependencies,
    ...pkg.devDependencies,
  };
  manifests.set(
    name,
    new Set(Object.keys(deps).filter((d) => packages.has(d))),
  );
}
inspect("manifests", manifests);

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const file = dir + "/" + e.name;
    return e.isDirectory() ? files(file) : [file];
  });
}
for (const [label, folder, ext] of [
  ["source", "src", ".ts"],
  ["esm", "dist", ".js"],
  ["commonjs", "dist", ".cjs"],
  ["declarations", "dist", ".d.ts"],
  ["commonjsTypes", "dist", ".d.cts"],
]) {
  const graph = new Map(),
    runtime = new Map();
  for (const { root, pkg } of packages.values()) {
    const dir = root + "/" + folder;
    for (const key of Object.keys(pkg.exports)) {
      const file = dir + "/" + (key === "." ? "index" : key.slice(2)) + ext;
      if (!existsSync(file))
        throw Error("Missing entry " + file + " (build packages first)");
    }
    for (const file of files(dir).filter((f) => f.endsWith(ext))) {
      graph.set(file, new Set());
      runtime.set(file, new Set());
    }
  }
  for (const [file, edges] of graph) {
    const source = ts.createSourceFile(
      file,
      read(file),
      ts.ScriptTarget.Latest,
      true,
    );
    function add(spec, typeOnly = false) {
      if (!spec || !ts.isStringLiteralLike(spec)) return;
      const ref = spec.text;
      let base;
      if (ref.startsWith(".")) {
        base = path
          .join(path.dirname(file), ref)
          .replace(/\.(?:cjs|js|ts|cts)$/, "");
      } else if (ref.startsWith("@slimflux/")) {
        const [scope, id, ...sub] = ref.split("/");
        const entry = packages.get(scope + "/" + id);
        if (!entry) throw Error("Unknown workspace dependency " + ref);
        base = entry.root + "/" + folder + "/" + (sub.join("/") || "index");
      } else return;
      const target = [base + ext, base + "/index" + ext].find((f) =>
        graph.has(f),
      );
      if (!target) throw Error(file + " cannot resolve " + ref);
      edges.add(target);
      if (!typeOnly) runtime.get(file).add(target);
    }
    function walk(n) {
      if (ts.isImportDeclaration(n)) {
        const c = n.importClause,
          b = c?.namedBindings;
        add(
          n.moduleSpecifier,
          c?.isTypeOnly ||
            (!c?.name &&
              b &&
              ts.isNamedImports(b) &&
              b.elements.length > 0 &&
              b.elements.every((x) => x.isTypeOnly)),
        );
      } else if (ts.isExportDeclaration(n)) {
        const c = n.exportClause;
        add(
          n.moduleSpecifier,
          n.isTypeOnly ||
            (c &&
              ts.isNamedExports(c) &&
              c.elements.length > 0 &&
              c.elements.every((x) => x.isTypeOnly)),
        );
      } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument))
        add(n.argument.literal, true);
      else if (
        ts.isImportEqualsDeclaration(n) &&
        ts.isExternalModuleReference(n.moduleReference)
      )
        add(n.moduleReference.expression, n.isTypeOnly);
      else if (
        ts.isCallExpression(n) &&
        (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(n.expression) && n.expression.text === "require"))
      )
        add(n.arguments[0]);
      ts.forEachChild(n, walk);
    }
    walk(source);
  }
  inspect(label, graph);
  if (label === "source") inspect("sourceRuntime", runtime);
}
console.log(JSON.stringify(graphs, null, 2));
if (Object.values(graphs).some((g) => g.cycles.length)) process.exitCode = 1;
