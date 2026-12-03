import { parseSync } from "vite-plus";

const fileLimit = 600;
const functionLimit = 80;

function lineIndex(source) {
  const starts = [0];
  for (const newline of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) {
    starts.push(newline.index + newline[0].length);
  }
  function lineAt(offset) {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (starts[middle] <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  }
  return { starts, lineAt, length: starts.length - Number(starts.at(-1) === source.length) };
}

function callName(node) {
  if (node.type === "CallExpression") return callName(node.callee);
  if (node.type === "TaggedTemplateExpression") return callName(node.tag);
  if (node.type === "MemberExpression" && !node.computed) {
    return `${callName(node.object)}.${node.property.name}`;
  }
  return node.type === "Identifier" ? node.name : "";
}

function isSuiteCallback(node, parent) {
  if (parent?.type !== "CallExpression" || !parent.arguments.includes(node)) return false;
  const name = callName(parent.callee);
  return (
    /^(describe|suite)(\.|$)/.test(name) ||
    (name === "it.layer" && parent.callee.type === "CallExpression")
  );
}

function binding(node) {
  if (node.type === "VariableDeclarator") return node.id.name;
  if (node.type === "AssignmentExpression" && node.operator === "=") {
    return node.left.type === "Identifier" ? node.left.name : undefined;
  }
  if (["ClassDeclaration", "ClassExpression", "TSModuleDeclaration"].includes(node.type)) {
    return node.id?.name ?? node.id?.value;
  }
  if (["Property", "MethodDefinition", "PropertyDefinition"].includes(node.type)) {
    const key = node.key;
    if (node.computed && key.type !== "Literal") return undefined;
    const name = key.name ?? key.value;
    if (name != null)
      return `${node.static ? "static " : ""}${node.kind ?? ""}:${key.type === "PrivateIdentifier" ? "#" : ""}${name}`;
  }
}

function collect(path, source, lines) {
  const { program, errors } = parseSync(path, source);
  if (errors.length) throw new Error(`${path}: ${errors[0].message}`);
  const isTest = /(?:\.(?:test|spec)\.|(?:^|\/)(?:__tests__|tests?)\/)/.test(path);
  const functions = [];
  const long = new Set();

  function position(offset) {
    const line = lines.lineAt(offset);
    return { line, column: offset - lines.starts[line - 1] };
  }

  function visit(node, parent, owners, siblings) {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parent, owners, siblings);
      return;
    }
    if (!node?.type) return;
    const bound = binding(node);
    const assigned =
      parent && (parent.value === node || parent.init === node || parent.right === node)
        ? binding(parent)
        : undefined;
    if (bound != null) owners = [...owners, bound];
    if (
      assigned == null &&
      (node.type === "ObjectExpression" || (node.type === "ClassExpression" && !node.id))
    ) {
      owners = [...owners, position(node.start)];
    }
    if (
      node.body &&
      ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(node.type)
    ) {
      const isMethod =
        parent.type === "MethodDefinition" || (parent.type === "Property" && parent.method);
      const start = position(isMethod ? parent.key.start : node.start);
      const end = position(node.end - 1);
      const label = assigned ?? node.id?.name;
      if (assigned == null && label != null) owners = [...owners, label];
      const entry = { start, end, label, owners, children: [], length: end.line - start.line + 1 };
      siblings.push(entry);
      if (entry.length > functionLimit && !(isTest && isSuiteCallback(node, parent)))
        long.add(entry);
      siblings = entry.children;
      owners = [];
    }
    for (const child of Object.values(node)) visit(child, node, owners, siblings);
  }
  visit(program, null, [], functions);
  return { functions, long };
}

function matchExisting(current, previous, mapLine, long) {
  if (!previous.length || !current.length) return;
  const unmatched = new Set(previous);
  const matches = new Map();

  function key(entry, anchor, map) {
    const mapped = (pos) => {
      const line = map(pos.line);
      return line == null ? null : [line, pos.column];
    };
    const owners = entry.owners.map((owner) => (typeof owner === "string" ? owner : mapped(owner)));
    if (owners.includes(null)) return null;
    if (!anchor && entry.label == null) return null;
    const point = anchor ? mapped(entry[anchor]) : null;
    if (anchor && !point) return null;
    return JSON.stringify([entry.label != null, owners, point]);
  }

  for (const anchor of ["start", "end", null]) {
    const groups = new Map();
    for (const old of unmatched) {
      const id = key(old, anchor, (line) => line);
      if (id == null) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(old);
    }
    for (const entry of current) {
      if (matches.has(entry)) continue;
      const group = groups.get(key(entry, anchor, mapLine));
      if (group?.length !== 1) continue;
      const old = group.pop();
      unmatched.delete(old);
      matches.set(entry, old);
      long.delete(entry);
    }
  }
  for (const [entry, old] of matches) matchExisting(entry.children, old.children, mapLine, long);
}

export function checkCodeLength(path, source, previous) {
  const errors = [];
  const lines = lineIndex(source);
  if (!previous && lines.length > fileLimit) {
    errors.push(`${path}:1: New file has ${lines.length} lines (maximum ${fileLimit}).`);
  }
  if (lines.length <= functionLimit) return errors;
  const { functions, long } = collect(path, source, lines);
  if (long.size && previous) {
    const oldSource = previous.read();
    const old = collect(path, oldSource, lineIndex(oldSource));
    matchExisting(functions, old.functions, previous.mapLine, long);
  }
  for (const entry of long) {
    errors.push(
      `${path}:${entry.start.line}: ${entry.label ?? "Function"} has ${entry.length} lines (maximum ${functionLimit}).`,
    );
  }
  return errors;
}
