const supportedExtensions = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
export const maxSourceSize = 2_000_000;

function lineCounter(source) {
  let offset = 0;
  let line = 1;
  return (target) => {
    if (target < offset) {
      offset = 0;
      line = 1;
    }
    for (; offset < target; offset += 1) {
      if (source[offset] === "\n") line += 1;
    }
    return line;
  };
}

function unquote(value) {
  return value.slice(1, -1);
}

function beginsRegularExpression(source, index) {
  // Treat "</" as a JSX closing tag, not the start of a regular expression.
  if (source[index - 1] === "<") return false;
  const prefix = source.slice(0, index).trimEnd();
  if (!prefix) return true;
  const previous = prefix.at(-1);
  if ("([{,:;=!?&|+*%^~<>-".includes(previous)) return true;
  return /\b(?:return|throw|case|delete|typeof|void|new|in|of|yield|await)$/.test(prefix);
}

function lexicalCodeMap(source) {
  const code = new Uint8Array(source.length);
  let state = "code";
  let inCharacterClass = false;
  let quoteFollowsEquals = false;
  let braceDepth = 0;
  const templateBoundaries = [];

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];

    if (state === "line-comment") {
      if (current === "\n") {
        state = "code";
        code[index] = 1;
      }
      continue;
    }
    if (state === "block-comment") {
      if (current === "*" && next === "/") {
        index += 1;
        state = "code";
      }
      continue;
    }
    if (state === "single-quote" || state === "double-quote") {
      if (current === "\\") {
        index += 1;
        continue;
      }
      const terminator = state === "single-quote" ? "'" : '"';
      if (current === terminator) state = "code";
      // A line break ends a quoted literal, as it does in JavaScript, so an
      // apostrophe in JSX text cannot hide the lines that follow it. A JSX
      // attribute value such as className="..." may span lines, so it stays open.
      if (current === "\n" && !quoteFollowsEquals) {
        state = "code";
        code[index] = 1;
      }
      continue;
    }
    if (state === "template") {
      if (current === "\\") {
        index += 1;
        continue;
      }
      if (current === "`") {
        state = "code";
        continue;
      }
      if (current === "$" && next === "{") {
        templateBoundaries.push(braceDepth);
        braceDepth += 1;
        state = "code";
        index += 1;
      }
      continue;
    }
    if (state === "regular-expression") {
      if (current === "\\") {
        index += 1;
        continue;
      }
      if (current === "\n") {
        state = "code";
        code[index] = 1;
        continue;
      }
      if (current === "[") inCharacterClass = true;
      if (current === "]") inCharacterClass = false;
      if (current === "/" && !inCharacterClass) {
        state = "code";
        while (/[a-z]/i.test(source[index + 1] ?? "")) index += 1;
      }
      continue;
    }

    code[index] = 1;
    if (current === "/" && next === "/") {
      code[index] = 0;
      state = "line-comment";
      index += 1;
      continue;
    }
    if (current === "/" && next === "*") {
      code[index] = 0;
      state = "block-comment";
      index += 1;
      continue;
    }
    if (current === "'" || current === '"' || current === "`") {
      code[index] = 0;
      quoteFollowsEquals = source[index - 1] === "=";
      state =
        current === "'" ? "single-quote" : current === '"' ? "double-quote" : "template";
      continue;
    }
    if (current === "{") {
      braceDepth += 1;
      continue;
    }
    if (current === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      const templateBoundary = templateBoundaries.at(-1);
      if (templateBoundary !== undefined && braceDepth === templateBoundary) {
        code[index] = 0;
        templateBoundaries.pop();
        state = "template";
      }
      continue;
    }
    if (current === "/" && beginsRegularExpression(source, index)) {
      code[index] = 0;
      state = "regular-expression";
      inCharacterClass = false;
    }
  }
  return code;
}

export function scanSource(sourceInput, file = "<memory>") {
  const source = String(sourceInput);
  if (source.length > maxSourceSize) {
    throw new RangeError(`Source file "${file}" exceeds the 2 MB scan limit.`);
  }
  const references = [];
  const dynamicReferences = [];
  const codePositions = lexicalCodeMap(source);
  const lineAt = lineCounter(source);
  const patterns = [
    {
      kind: "evaluation",
      expression:
        /\b(?:flags?\??\.(?:isEnabled|enabled|get|variation)|featureFlag)\s*(?:\?\.\s*)?(?:<(?:[^<>()]|<[^<>()]*>)*>\s*)?\(\s*([^,\n)]+)/g
    },
    {
      kind: "component",
      expression: /<(?:FeatureFlag|FlagGate)\b(?:[^>{]|\{(?:[^{}]|\{[^{}]*\})*\})*\b(?:name|flagKey)\s*=\s*({[^}]+}|["'][^"']+["'])/g
    }
  ];

  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern.expression)) {
      if (!codePositions[match.index ?? 0]) continue;
      // "function featureFlag(key)" declares a helper. It does not read a flag.
      if (/\bfunction\s*\*?\s*$/.test(source.slice(Math.max(0, match.index - 40), match.index))) {
        continue;
      }
      const argument = match[1].trim();
      const literal =
        /^["'][^"']+["']$/.test(argument)
          ? unquote(argument)
          : /^\{\s*["'][^"']+["']\s*\}$/.test(argument)
            ? unquote(argument.replace(/[{}\s]/g, ""))
            : null;
      const record = {
        file,
        line: lineAt(match.index ?? 0),
        kind: pattern.kind,
        expression: match[0].slice(0, 180)
      };
      if (literal) {
        references.push({ ...record, key: literal });
      } else {
        dynamicReferences.push({ ...record, keyExpression: argument.slice(0, 120) });
      }
    }
  }

  return { references, dynamicReferences };
}

export function isSupportedSource(filename) {
  const dot = filename.lastIndexOf(".");
  return dot >= 0 && supportedExtensions.has(filename.slice(dot).toLowerCase());
}
