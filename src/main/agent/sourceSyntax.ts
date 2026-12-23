import type ts from 'typescript';
import { suitePath } from './sourceIntent';

const assertion =
  /\b(?:assert(?:[A-Z]\w*)?|expect|should|fail|equal|strictEqual|deepEqual|assert_eq|assert_ne)\b/u;
const testModule = /^(?:node:test|vitest|@jest\/globals|mocha|@playwright\/test)$/u;

function javascript(file: string, text: string) {
  // Load the compiler only when a verified coding task actually edits JS/TS.
  const ts: typeof import('typescript') = require('typescript');
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  if ('parseDiagnostics' in tree && Array.isArray(tree.parseDiagnostics) && tree.parseDiagnostics.length)
    throw new Error('无法解析源码。');
  const printer = ts.createPrinter({ removeComments: true });
  const code = printer.printFile(tree).trim();
  const names: string[] = [];
  const testBodies: string[] = [];
  const values: string[] = [];
  let suite = suitePath(file);
  const calls = new Set(['test', 'it']);
  function moduleName(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first)) return first.text;
    }
    return '';
  }
  function collectResult(expr: ts.Expression) {
    while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
    values.push(
      ts.isStringLiteralLike(expr)
        ? JSON.stringify(expr.text)
        : printer.printNode(ts.EmitHint.Expression, expr, tree)
    );
  }
  // An enabled callback is required for execution evidence. A same-named
  // test elsewhere can pass even when this registration is disabled.
  function inactiveOptions(args: readonly ts.Expression[]) {
    if (args.length < 3) return false;
    const options = args[1];
    if (!ts.isObjectLiteralExpression(options)) return true;
    return options.properties.some((property) => {
      if (
        !ts.isPropertyAssignment(property) ||
        (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name))
      )
        return true;
      return (
        /^(?:skip|todo|only|fixme)$/u.test(property.name.text) &&
        property.initializer.kind !== ts.SyntaxKind.FalseKeyword
      );
    });
  }
  function visit(node: ts.Node, disabled: boolean, testCallback = false) {
    if (ts.isFunctionLike(node) && !testCallback) disabled = true;
    let registerChildren = false;
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isSwitchStatement(node) ||
      (ts.isBinaryExpression(node) &&
        [
          ts.SyntaxKind.AmpersandAmpersandToken,
          ts.SyntaxKind.BarBarToken,
          ts.SyntaxKind.QuestionQuestionToken
        ].includes(node.operatorToken.kind))
    )
      disabled = true;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      testModule.test(node.moduleSpecifier.text)
    )
      suite = true;
    if (ts.isVariableDeclaration(node) && node.initializer && testModule.test(moduleName(node.initializer))) {
      suite = true;
      if (ts.isIdentifier(node.name)) calls.add(node.name.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const nested = ts.isPropertyAccessExpression(callee);
      if (nested && /^(?:skip|todo|fixme|only)$/u.test(callee.name.text)) disabled = true;
      if (ts.isIdentifier(callee) && /^(?:describe|suite)$/u.test(callee.text)) {
        registerChildren = true;
        if (inactiveOptions(node.arguments)) disabled = true;
      }
      if (testModule.test(moduleName(node))) suite = true;
      if (
        (ts.isIdentifier(callee) && calls.has(callee.text)) ||
        testModule.test(moduleName(callee)) ||
        (nested && /^(?:Deno|t)$/u.test(callee.expression.getText(tree)) && callee.name.text === 'test')
      ) {
        suite = true;
        registerChildren = true;
        if (inactiveOptions(node.arguments)) disabled = true;
        const [title] = node.arguments;
        const callback = node.arguments.at(-1);
        if (
          !disabled &&
          title &&
          ts.isStringLiteralLike(title) &&
          callback &&
          (ts.isFunctionExpression(callback) || ts.isArrowFunction(callback))
        ) {
          let asserted = false;
          function inspect(inner: ts.Node) {
            if (ts.isCallExpression(inner)) {
              let target = inner.expression;
              while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))
                target = target.expression;
              if (
                (ts.isIdentifier(target) && assertion.test(target.text)) ||
                /^(?:node:)?assert(?:\/strict)?$/u.test(moduleName(target))
              )
                asserted = true;
            }
            if (!asserted) ts.forEachChild(inner, inspect);
          }
          inspect(callback.body);
          if (asserted) {
            names.push(title.text.trim());
            testBodies.push(
              JSON.stringify([title.text.trim(), printer.printNode(ts.EmitHint.Expression, callback, tree)])
            );
          }
        }
      }
    }
    if (ts.isReturnStatement(node) && node.expression) collectResult(node.expression);
    if (ts.isExportAssignment(node) && !ts.isArrowFunction(node.expression)) collectResult(node.expression);
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) collectResult(node.body);
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      /^(?:module\.exports|exports)(?:\.\w+)?$/u.test(node.left.getText(tree)) &&
      !ts.isArrowFunction(node.right) &&
      !ts.isFunctionExpression(node.right)
    )
      collectResult(node.right);
    ts.forEachChild(node, (child) =>
      visit(child, disabled, registerChildren && ts.isCallExpression(node) && node.arguments.at(-1) === child)
    );
  }
  visit(tree, false);
  return { code, suite, names, values, testBodies };
}

// For other source languages retain quoted strings, including comment characters
// in literals, but do not count whitespace or comments as an implementation.
function other(file: string, text: string) {
  const hash = /\.(?:py|rb|ps1|sh|bash|zsh|graphql)$/iu.test(file);
  const tokens =
    /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60[^\x60]*\x60|\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*|--[^\n]*/gu;
  const active = text.replace(tokens, (part) => {
    if (part.startsWith('#')) return hash ? '' : part;
    if (part.startsWith('--')) return file.endsWith('.sql') ? '' : part;
    return part.startsWith('/') && !hash ? ' ' : part;
  });
  const code = active.replace(/\s+/g, ' ').trim();
  const syntax = active.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60[^\x60]*\x60/gu, '""');
  const names = [
    ...syntax.matchAll(
      /^\s*(?:(?:async\s+)?def\s+(test_\w+)|func\s+(Test\w+)|#\[test\]\s*fn\s+(\w+)|@Test\s+(?:public\s+)?(?:void|fun)\s+(\w+))\s*\(/gmu
    )
  ].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
  const suite = suitePath(file) || names.length > 0;
  const values = [...syntax.matchAll(/\breturn\s+(-?\d+(?:\.\d+)?|true|false|null)\s*(?=[;}\n]|$)/giu)].map(
    (m) => m[1]
  );
  return {
    code,
    suite,
    testBodies: undefined,
    names: assertion.test(syntax) || /\bt\.(?:Fatal|Error)f?\(/u.test(syntax) ? names : [],
    values
  };
}

export function sourceSyntax(file: string, text: string) {
  return /\.[cm]?[jt]sx?$/iu.test(file) ? javascript(file, text) : other(file, text);
}
