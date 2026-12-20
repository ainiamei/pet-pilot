import type ts from 'typescript';
import { captureFileVersion } from '../store/fileVersionGuard';

/** Recognize test conventions even inside a compound name like PriceTest or testPrice. */
export function protectedCheckPath(relative: string) {
  const words = relative.replace(/([a-z0-9])([A-Z])|([A-Z])([A-Z][a-z])/gu, '$1$3-$2$4');
  return /(?:^|[\\/._-])(?:tests?|specs?|assertions?|fixtures?|snapshots?|config|node_modules|vendor|git)(?:[\\/._-]|$)/iu.test(
    words
  );
}

// A script named by the project may delegate its assertions to an unremarkably
// named module. Inspect syntax, not comments or stack traces. An assertion in
// a function can be a production precondition, so protect the call itself.
function assertions(file: string, text: string) {
  // Most checks never edit source. Keep the compiler off the session and receipt read paths.
  const ts: typeof import('typescript') = require('typescript');
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const calls: string[] = [];
  const names = new Set(['assert']);
  const assertModule = /^(?:node:)?assert(?:\/strict)?$/u;
  const testModule = /^(?:node:test|vitest|@jest\/globals|mocha|@playwright\/test)$/u;
  const collect = (binding: ts.BindingName | ts.NamedImportBindings): void => {
    if (ts.isIdentifier(binding)) names.add(binding.text);
    else if (ts.isNamespaceImport(binding)) names.add(binding.name.text);
    else for (const item of binding.elements) if (!ts.isOmittedExpression(item)) collect(item.name);
  };
  function requiredModule(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const [id] = node.arguments;
      if (id && ts.isStringLiteral(id)) return id.text;
    }
  }
  // Collect ES module bindings first, since imports can follow their use.
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const id = statement.moduleSpecifier.text;
    if (testModule.test(id)) return { suite: true, calls };
    const clause = statement.importClause;
    if (!clause || !assertModule.test(id)) continue;
    if (clause.name) collect(clause.name);
    if (clause.namedBindings) collect(clause.namedBindings);
  }
  let suite = false;
  const visit = (node: ts.Node, insideFunction: boolean) => {
    if (suite) return;
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      assertModule.test(requiredModule(node.initializer) ?? '')
    ) {
      collect(node.name);
    }
    if (ts.isCallExpression(node)) {
      let target = node.expression;
      while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
        target = target.expression;
      if (
        testModule.test(requiredModule(node) ?? '') ||
        (ts.isIdentifier(target) && /^(?:describe|it|test|expect)$/u.test(target.text))
      ) {
        suite = true;
        return;
      }
      if (
        (ts.isIdentifier(target) && names.has(target.text)) ||
        assertModule.test(requiredModule(target) ?? '')
      ) {
        if (!insideFunction) suite = true;
        else calls.push(node.getText(tree));
        return;
      }
    }
    const nested = insideFunction || ts.isFunctionLike(node);
    ts.forEachChild(node, (child) => visit(child, nested));
  };
  visit(tree, false);
  return { suite, calls };
}

/** Read and fingerprint the same bytes before allowing an automatic correction. */
export function repairDigest(file: string, realPath: string, next: string) {
  if (!/\.[cm]?[jt]sx?$/iu.test(file)) return captureFileVersion(file).digest;
  const chunks: Buffer[] = [];
  const version = captureFileVersion(file, { realPath, maxBytes: 2 * 1024 * 1024, chunks });
  const original = Buffer.concat(chunks).toString('utf8');
  if (
    /(?:assert|node:test|vitest|@jest\/globals|mocha|@playwright\/test|\b(?:describe|test|it|expect)\b)/u.test(
      original
    )
  ) {
    const prior = assertions(file, original);
    if (prior.suite) return;
    if (prior.calls.length && JSON.stringify(prior.calls) !== JSON.stringify(assertions(file, next).calls))
      return;
  }
  return version.digest;
}
