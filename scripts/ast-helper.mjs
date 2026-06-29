#!/usr/bin/env node
// ast-helper.mjs — deterministic AST tool for editing React TSX files.
// GENERAL: hardcodes no app-specific selectors, class names, values, or strings.
// Reads one JSON object from stdin, writes one JSON object to stdout.

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

// Resolve ts-morph from the app's node_modules regardless of cwd.
const here = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
let tsMorph
{
  const candidates = [
    'ts-morph',
    path.join(here, '..', 'app', 'node_modules', 'ts-morph'),
    path.join(here, '..', 'node_modules', 'ts-morph'),
  ]
  let lastErr
  for (const c of candidates) {
    try {
      tsMorph = require(c)
      break
    } catch (e) {
      lastErr = e
    }
  }
  if (!tsMorph) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: 'cannot resolve ts-morph: ' + (lastErr && lastErr.message) }),
    )
    process.exit(0)
  }
}

const { Project, SyntaxKind, Node } = tsMorph

// ---------- stdin ----------
function readStdin() {
  return new Promise((resolve) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (c) => (data += c))
    process.stdin.on('end', () => resolve(data))
    if (process.stdin.isTTY) resolve('')
  })
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj))
}

// ---------- project / source loading ----------
function loadSource(file) {
  const project = new Project({
    useInMemoryFileSystem: false,
    skipAddingFilesFromTsConfig: true,
    skipFileDependencyResolution: true,
    compilerOptions: { jsx: 2, allowJs: true }, // jsx: React (2)
  })
  const sf = project.addSourceFileAtPath(file)
  return { project, sf }
}

// ---------- JSX helpers ----------

// Get the opening element node (JsxOpeningElement or JsxSelfClosingElement) for a JSX node.
function openingOf(node) {
  if (Node.isJsxElement(node)) return node.getOpeningElement()
  if (Node.isJsxSelfClosingElement(node)) return node
  return null
}

function tagNameOf(node) {
  const open = openingOf(node)
  if (!open) return null
  const tn = open.getTagNameNode()
  return tn ? tn.getText() : null
}

// Extract className token string (best-effort) from a JSX element.
function classNameStringOf(node) {
  const open = openingOf(node)
  if (!open) return ''
  const attr = open.getAttributes().find(
    (a) => Node.isJsxAttribute(a) && a.getNameNode().getText() === 'className',
  )
  if (!attr) return ''
  const init = attr.getInitializer()
  if (!init) return ''
  // className="a b"
  if (Node.isStringLiteral(init)) return init.getLiteralText()
  // className={...}
  if (Node.isJsxExpression(init)) {
    const expr = init.getExpression()
    if (!expr) return ''
    return collectStringLiterals(expr)
  }
  return ''
}

// Recursively collect all string/no-substitution-template literal text inside an expression,
// joined by spaces. Handles {'a b'}, {`a b`}, {clsx('a', cond && 'b')}, string concatenation, etc.
function collectStringLiterals(expr) {
  const parts = []
  const visit = (n) => {
    if (Node.isStringLiteral(n) || Node.isNoSubstitutionTemplateLiteral(n)) {
      parts.push(n.getLiteralText())
    } else if (Node.isTemplateExpression(n)) {
      parts.push(n.getHead().getLiteralText())
      for (const span of n.getTemplateSpans()) parts.push(span.getLiteral().getLiteralText())
    }
    n.forEachChild(visit)
  }
  visit(expr)
  return parts.join(' ')
}

function classTokens(node) {
  return classNameStringOf(node)
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

// Concatenate JSXText descendants, trim, collapse whitespace.
function textOf(node) {
  let buf = ''
  const visit = (n) => {
    if (Node.isJsxText(n)) buf += n.getText()
    n.forEachChild(visit)
  }
  visit(node)
  return buf.replace(/\s+/g, ' ').trim()
}

function idAttrOf(node) {
  const open = openingOf(node)
  if (!open) return null
  const attr = open.getAttributes().find(
    (a) => Node.isJsxAttribute(a) && a.getNameNode().getText() === 'id',
  )
  if (!attr) return null
  const init = attr.getInitializer()
  if (!init) return null
  if (Node.isStringLiteral(init)) return init.getLiteralText()
  if (Node.isJsxExpression(init)) {
    const e = init.getExpression()
    if (e && (Node.isStringLiteral(e) || Node.isNoSubstitutionTemplateLiteral(e))) return e.getLiteralText()
  }
  return null
}

// Name of the enclosing function component (function declaration / arrow / function expr
// assigned to a Capitalized name, or default-exported function).
function enclosingComponentName(node) {
  let cur = node.getParent()
  while (cur) {
    if (Node.isFunctionDeclaration(cur)) {
      const nm = cur.getName()
      if (nm) return nm
      // default export anonymous function — try to detect via export modifier; no name → null
    }
    if (Node.isFunctionExpression(cur) || Node.isArrowFunction(cur)) {
      // walk up to a variable declaration name
      const vd = cur.getParentIfKind(SyntaxKind.VariableDeclaration)
      if (vd) return vd.getName()
    }
    cur = cur.getParent()
  }
  return null
}

// Collect all JSX element-ish nodes (JsxElement, JsxSelfClosingElement) in the file.
function allJsxElements(sf) {
  const els = []
  sf.forEachDescendant((n) => {
    if (Node.isJsxElement(n) || Node.isJsxSelfClosingElement(n)) els.push(n)
  })
  return els
}

// Match a node against a target descriptor's NON-line fields (all present must hold).
// `line` is handled separately in findMatches because it requires a containment fallback
// over the candidate set rather than a per-node boolean test.
function matchesTarget(node, target) {
  if (target.tag != null) {
    const t = tagNameOf(node)
    if (t !== target.tag) return false
  }
  if (target.classIncludes != null) {
    if (!classTokens(node).includes(target.classIncludes)) return false
  }
  if (target.textIncludes != null) {
    if (!textOf(node).includes(target.textIncludes)) return false
  }
  if (target.idAttr != null) {
    if (idAttrOf(node) !== target.idAttr) return false
  }
  if (target.component != null) {
    if (enclosingComponentName(node) !== target.component) return false
  }
  return true
}

// 1-based start line of a node's opening element/tag.
function openingStartLine(node) {
  const open = openingOf(node)
  const probe = open || node
  const sf = probe.getSourceFile()
  return sf.getLineAndColumnAtPos(probe.getStart()).line
}

// Does the node's full span contain the given 1-based line?
function spanContainsLine(node, line) {
  const sf = node.getSourceFile()
  const startLine = sf.getLineAndColumnAtPos(node.getStart()).line
  const endLine = sf.getLineAndColumnAtPos(node.getEnd()).line
  return startLine <= line && line <= endLine
}

// Apply the `line` discriminator to a candidate list (already filtered by other fields).
// Prefer elements whose OPENING tag starts exactly on `line`; if none, fall back to the
// INNERMOST element whose full span contains `line`.
function applyLineFilter(candidates, line) {
  const exact = candidates.filter((n) => openingStartLine(n) === line)
  if (exact.length) return exact
  const containing = candidates.filter((n) => spanContainsLine(n, line))
  if (!containing.length) return []
  // Innermost = the one(s) not containing any other containing candidate. Equivalently,
  // pick the candidate with the largest start position (deepest in the tree). To be robust
  // against ties, keep all candidates that contain no other containing candidate.
  const innermost = containing.filter(
    (n) =>
      !containing.some(
        (m) => m !== n && m.getStart() >= n.getStart() && m.getEnd() <= n.getEnd(),
      ),
  )
  return innermost.length ? innermost : containing
}

function findMatches(sf, target) {
  let candidates = allJsxElements(sf).filter((n) => matchesTarget(n, target))
  if (target && target.line != null) {
    candidates = applyLineFilter(candidates, target.line)
  }
  return candidates
}

function describeMatch(node) {
  const start = node.getStart()
  const sf = node.getSourceFile()
  const lac = sf.getLineAndColumnAtPos(start)
  const text = textOf(node)
  return {
    line: lac.line,
    col: lac.column,
    tag: tagNameOf(node),
    text: text.slice(0, 40),
  }
}

// ---------- commands ----------

function cmdVerify(input) {
  let loaded
  try {
    loaded = loadSource(input.file)
  } catch (e) {
    return { ok: false, error: 'cannot load file: ' + e.message }
  }
  const { sf } = loaded
  try {
    const matches = findMatches(sf, input.target || {})
    return {
      ok: true,
      count: matches.length,
      unique: matches.length === 1,
      matches: matches.map(describeMatch),
    }
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

// ---- ops ----

// Find the function component node by name within the source file.
function findComponent(sf, name) {
  let found = null
  sf.forEachDescendant((n) => {
    if (found) return
    if (Node.isFunctionDeclaration(n) && n.getName() === name) {
      found = n
    } else if (
      (Node.isArrowFunction(n) || Node.isFunctionExpression(n))
    ) {
      const vd = n.getParentIfKind(SyntaxKind.VariableDeclaration)
      if (vd && vd.getName() === name) found = n
    }
  })
  return found
}

// Get the body Block of a function-like node (declaration / arrow / function expr).
function bodyBlockOf(fn) {
  const body = fn.getBody()
  if (body && Node.isBlock(body)) return body
  return null
}

function opEnsureImport(sf, op) {
  const { module, names = [], default: defaultName } = op
  if (!module) throw new Error('ensure_import requires module')
  const existing = sf.getImportDeclaration((d) => d.getModuleSpecifierValue() === module)
  if (existing) {
    const haveNamed = new Set(existing.getNamedImports().map((ni) => ni.getName()))
    const toAdd = names.filter((n) => !haveNamed.has(n))
    let changed = false
    if (toAdd.length) {
      existing.addNamedImports(toAdd)
      changed = true
    }
    if (defaultName && !existing.getDefaultImport()) {
      existing.setDefaultImport(defaultName)
      changed = true
    }
    return { changed, detail: `merged into existing import from '${module}'` + (toAdd.length ? ` (added ${toAdd.join(', ')})` : '') }
  }
  const decl = { moduleSpecifier: module }
  if (defaultName) decl.defaultImport = defaultName
  if (names.length) decl.namedImports = names.slice()
  sf.addImportDeclaration(decl)
  return { changed: true, detail: `created import from '${module}'` }
}

function opEnsureConst(sf, op) {
  const { component, name, init } = op
  if (!component || !name || init == null) throw new Error('ensure_const requires component, name, init')
  const fn = findComponent(sf, component)
  if (!fn) throw new Error(`component '${component}' not found`)
  const block = bodyBlockOf(fn)
  if (!block) throw new Error(`component '${component}' has no block body`)
  // Idempotency: skip if a binding `name` already exists in the component body.
  for (const stmt of block.getStatements()) {
    if (Node.isVariableStatement(stmt)) {
      for (const d of stmt.getDeclarations()) {
        if (d.getName() === name) return { changed: false, detail: `const '${name}' already exists` }
      }
    }
  }
  block.insertStatements(0, `const ${name} = ${init};`)
  return { changed: true, detail: `inserted const '${name}'` }
}

// Resolve a UNIQUE element from a target, throwing on missing / non-unique.
function uniqueTarget(sf, target) {
  const matches = findMatches(sf, target || {})
  if (matches.length === 0) throw new Error('target not found')
  if (matches.length > 1) throw new Error(`target not unique (${matches.length} matches)`)
  return matches[0]
}

function getAttribute(open, name) {
  return open.getAttributes().find(
    (a) => Node.isJsxAttribute(a) && a.getNameNode().getText() === name,
  )
}

function opSetAttr(sf, op) {
  const { target, name, value, expr } = op
  if (!name) throw new Error('set_attr requires name')
  if (value == null) throw new Error('set_attr requires value (got null/undefined)')  // "undefined" 리터럴 주입 방지
  const node = uniqueTarget(sf, target)
  const open = openingOf(node)
  const attr = getAttribute(open, name)
  const newInit = expr ? `{${value}}` : `"${String(value).replace(/"/g, '\\"')}"`
  if (attr) {
    attr.setInitializer(newInit)
    return { changed: true, detail: `replaced attr '${name}'` }
  }
  open.addAttribute({ name, initializer: newInit })
  return { changed: true, detail: `added attr '${name}'` }
}

function opWrapHandler(sf, op) {
  const { target, name, code } = op
  if (!name || code == null) throw new Error('wrap_handler requires name and code')
  const node = uniqueTarget(sf, target)
  const open = openingOf(node)
  const attr = getAttribute(open, name)

  // (a) attribute absent
  if (!attr) {
    open.addAttribute({ name, initializer: `{(e) => { ${code} }}` })
    return { changed: true, detail: `added handler '${name}'` }
  }
  const init = attr.getInitializer()
  if (!init || !Node.isJsxExpression(init)) {
    // string literal handler is invalid for events; replace defensively
    attr.setInitializer(`{(e) => { ${code} }}`)
    return { changed: true, detail: `reset handler '${name}'` }
  }
  const expr = init.getExpression()
  if (!expr) {
    attr.setInitializer(`{(e) => { ${code} }}`)
    return { changed: true, detail: `reset empty handler '${name}'` }
  }

  if (Node.isArrowFunction(expr)) {
    const params = expr.getParameters()
    const paramName = params.length ? params[0].getName() : 'e'
    const paramList = params.map((p) => p.getText()).join(', ') || paramName
    const body = expr.getBody()
    if (Node.isBlock(body)) {
      // (b) block body → append statement
      body.addStatements(code)
      return { changed: true, detail: `appended to block handler '${name}'`, paramName }
    } else {
      // (c) expression body → convert to block. Rebuild the whole initializer to avoid
      // node-staleness issues from mutating the arrow body in place.
      const origText = body.getText()
      attr.setInitializer(`{(${paramList}) => { ${origText}; ${code} }}`)
      return { changed: true, detail: `converted expr handler '${name}' to block`, paramName }
    }
  }

  // (d) identifier / function reference / other expression `foo` → wrap
  const refText = expr.getText()
  attr.setInitializer(`{(e) => { ${refText}(e); ${code} }}`)
  return { changed: true, detail: `wrapped reference handler '${name}'` }
}

function opDeleteJsx(sf, op) {
  const { target } = op
  const node = uniqueTarget(sf, target)
  const parent = node.getParent()

  // Determine the full span to remove. Start from the node's own start (after leading
  // trivia) and end at its end. Then, if the node is a JSX child, also consume a single
  // adjacent trivial (whitespace-only) JSXText sibling so we don't leave a blank line.
  let start = node.getStart()
  let end = node.getEnd()

  if (Node.isJsxElement(parent) || Node.isJsxFragment(parent) || Node.isJsxExpression(parent)) {
    const siblings = parent.forEachChildAsArray
      ? parent.forEachChildAsArray()
      : parent.getChildren()
    const idx = siblings.indexOf(node)
    const isTrivialText = (n) => n && Node.isJsxText(n) && n.getText().trim() === ''
    // Prefer to also remove a trailing whitespace JSXText sibling; else a leading one.
    const after = idx >= 0 ? siblings[idx + 1] : null
    const before = idx >= 0 ? siblings[idx - 1] : null
    if (isTrivialText(after)) {
      end = after.getEnd()
    } else if (isTrivialText(before)) {
      start = before.getStart()
    }
  }

  const full = sf.getFullText()
  const next = full.slice(0, start) + full.slice(end)
  sf.replaceWithText(next)
  return { changed: true, detail: 'deleted jsx element' }
}

function opReplaceExact(sf, op) {
  const { find, replace, expectCount = 1 } = op
  if (find == null || replace == null) throw new Error('replace_exact requires find and replace')
  const full = sf.getFullText()
  let count = 0
  let idx = 0
  while ((idx = full.indexOf(find, idx)) !== -1) {
    count++
    idx += find.length
  }
  if (count !== expectCount) {
    throw new Error(`expected ${expectCount} occurrence(s) of find, got ${count}`)
  }
  const next = full.split(find).join(replace)
  sf.replaceWithText(next)
  return { changed: true, detail: `replaced ${count} occurrence(s)` }
}

const OP_HANDLERS = {
  ensure_import: opEnsureImport,
  ensure_const: opEnsureConst,
  set_attr: opSetAttr,
  wrap_handler: opWrapHandler,
  delete_jsx: opDeleteJsx,
  replace_exact: opReplaceExact,
}

function cmdApply(input) {
  let loaded
  try {
    loaded = loadSource(input.file)
  } catch (e) {
    return { ok: false, error: 'cannot load file: ' + e.message }
  }
  const { sf } = loaded
  const ops = Array.isArray(input.ops) ? input.ops : []
  const applied = []
  const errors = []
  let anySucceeded = false

  for (const op of ops) {
    const kind = op && op.op
    const handler = OP_HANDLERS[kind]
    if (!handler) {
      errors.push({ op: kind || '(missing)', error: 'unknown op' })
      continue
    }
    try {
      const res = handler(sf, op)
      if (res && res.changed) anySucceeded = true
      applied.push({ op: kind, detail: res ? res.detail : '' })
    } catch (e) {
      errors.push({ op: kind, error: e.message })
    }
  }

  // 트랜잭셔널: 하나라도 실패하면 저장하지 않는다(부분 패치 방지). sf 인메모리 변경은 버려짐 → 파일 원본 유지.
  let changed = false
  const ok = errors.length === 0
  if (anySucceeded && ok) {
    try {
      sf.formatText()
    } catch {
      /* formatting is best-effort */
    }
    sf.saveSync()
    changed = true
  }

  return { ok, applied, errors, changed }
}

// ---------- main ----------
async function main() {
  const raw = await readStdin()
  let input
  try {
    input = JSON.parse(raw)
  } catch (e) {
    out({ ok: false, error: 'invalid JSON input: ' + e.message })
    return
  }
  if (!input || typeof input !== 'object') {
    out({ ok: false, error: 'input must be a JSON object' })
    return
  }
  try {
    if (input.cmd === 'verify') {
      out(cmdVerify(input))
    } else if (input.cmd === 'apply') {
      out(cmdApply(input))
    } else {
      out({ ok: false, error: `unknown cmd: ${input.cmd}` })
    }
  } catch (e) {
    out({ ok: false, error: e.message })
  }
}

main()
