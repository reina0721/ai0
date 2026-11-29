import ts from "typescript";

// Removes comments while retaining quoted strings. This keeps module
// specifiers available to the import scanner without treating commented-out
// imports as live dependencies.
export function stripComments(source) {
  let result = "";
  let state = "code";
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (state === "line-comment") {
      if (character === "\n" || character === "\r") {
        state = "code";
        result += character;
      } else {
        result += " ";
      }
      continue;
    }

    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        result += "  ";
        index += 1;
        state = "code";
      } else {
        result += character === "\n" || character === "\r" ? character : " ";
      }
      continue;
    }

    if (state === "single-quote" || state === "double-quote" || state === "template") {
      result += character;
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (
        (state === "single-quote" && character === "'") ||
        (state === "double-quote" && character === '"') ||
        (state === "template" && character === "`")
      ) {
        state = "code";
      }
      continue;
    }

    if (character === "/" && next === "/") {
      result += "  ";
      index += 1;
      state = "line-comment";
    } else if (character === "/" && next === "*") {
      result += "  ";
      index += 1;
      state = "block-comment";
    } else {
      result += character;
      if (character === "'") state = "single-quote";
      else if (character === '"') state = "double-quote";
      else if (character === "`") state = "template";
    }
  }

  return result;
}

// Masks comments and literal text while preserving executable template-literal
// expressions. It is intentionally separate from stripComments(): import
// scanning needs quoted module names, whereas call scanning must not mistake a
// documentation string such as "Date.now()" for executable code.
export function executableCodeOnly(source) {
  let result = "";
  let state = "code";
  let escaped = false;
  const templateExpressionDepths = [];

  const mask = (character) => (character === "\n" || character === "\r" ? character : " ");

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];

    if (state === "line-comment") {
      if (character === "\n" || character === "\r") {
        result += character;
        state = "code";
      } else {
        result += " ";
      }
      continue;
    }

    if (state === "block-comment") {
      if (character === "*" && next === "/") {
        result += "  ";
        index += 1;
        state = "code";
      } else {
        result += mask(character);
      }
      continue;
    }

    if (state === "single-quote" || state === "double-quote") {
      result += mask(character);
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (
        (state === "single-quote" && character === "'") ||
        (state === "double-quote" && character === '"')
      ) {
        state = "code";
      }
      continue;
    }

    if (state === "template") {
      result += mask(character);
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === "$" && next === "{") {
        result += " ";
        index += 1;
        templateExpressionDepths.push(1);
        state = "code";
      } else if (character === "`") {
        state = "code";
      }
      continue;
    }

    if (character === "/" && next === "/") {
      result += "  ";
      index += 1;
      state = "line-comment";
    } else if (character === "/" && next === "*") {
      result += "  ";
      index += 1;
      state = "block-comment";
    } else if (character === "'") {
      result += " ";
      state = "single-quote";
    } else if (character === '"') {
      result += " ";
      state = "double-quote";
    } else if (character === "`") {
      result += " ";
      state = "template";
    } else if (templateExpressionDepths.length > 0 && character === "{") {
      templateExpressionDepths[templateExpressionDepths.length - 1] += 1;
      result += character;
    } else if (templateExpressionDepths.length > 0 && character === "}") {
      const lastIndex = templateExpressionDepths.length - 1;
      templateExpressionDepths[lastIndex] -= 1;
      result += character;
      if (templateExpressionDepths[lastIndex] === 0) {
        templateExpressionDepths.pop();
        state = "template";
      }
    } else {
      result += character;
    }
  }

  return result;
}

export function moduleSpecifiers(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const specifiers = new Set();
  function add(node) {
    if (node && ts.isStringLiteralLike(node)) specifiers.add(node.text);
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        add(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return [...specifiers];
}


// Read descriptor declarations without loading plugin or application code. Shared contracts
// are identified by their public symbol, inline descriptors by the same ID/version as the host.
export function facetDeclarations(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const facets = [];
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !statement.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const variable of statement.declarationList.declarations) {
      const call = variable.initializer;
      if (!call || !ts.isCallExpression(call) || call.expression.getText(tree) !== "defineFacetPoint") continue;
      const spec = call.arguments[0];
      if (!spec) continue;
      let contract = spec.getText(tree);
      if (ts.isObjectLiteralExpression(spec)) {
        const fields = Object.fromEntries(spec.properties.filter(ts.isPropertyAssignment)
          .map(property => [property.name.getText(tree), property.initializer.getText(tree)]));
        contract = JSON.stringify([fields.owner, fields.name, fields.version]);
      }
      facets.push([variable.name.getText(tree), contract]);
    }
  }
  return facets;
}
