import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildInventory, renderMarkdown } from "../src/analysis.mjs";
import { isSupportedSource, scanSource } from "../src/scanner.mjs";

const snapshot = {
  capturedAt: "2026-01-01T00:00:00.000Z",
  environments: ["staging", "production"],
  flags: [
    {
      key: "finished",
      lifecycle: "archived",
      owner: "Team",
      environments: {
        staging: { mode: "fixed", variant: "on" },
        production: { mode: "fixed", variant: "on" }
      }
    },
    {
      key: "active",
      lifecycle: "active",
      environments: {
        staging: { mode: "rules" },
        production: { mode: "rules" }
      }
    }
  ]
};

function scanTree(files, ...options) {
  const root = mkdtempSync(path.join(tmpdir(), "flag-graveyard-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), content);
    }
    writeFileSync(path.join(root, "snapshot.json"), JSON.stringify(snapshot));
    return spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../src/cli.mjs", import.meta.url)),
        "scan",
        path.join(root, "snapshot.json"),
        path.join(root, "source"),
        ...options
      ],
      { encoding: "utf8" }
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("finds literal calls and component references with source lines", () => {
  const result = scanSource(
    `flags.isEnabled("finished");\n<FeatureFlag name={"active"}>x</FeatureFlag>`,
    "fixture.tsx"
  );
  assert.deepEqual(
    result.references.map(({ key, line, kind }) => ({ key, line, kind })),
    [
      { key: "finished", line: 1, kind: "evaluation" },
      { key: "active", line: 2, kind: "component" }
    ]
  );
});

test("reports source lines when call and component matches interleave", () => {
  const result = scanSource(
    ['<FlagGate flagKey="first" />', "", 'flags.get("second");', '<FeatureFlag name="third" />'].join(
      "\n"
    ),
    "order.tsx"
  );
  assert.deepEqual(
    result.references.map(({ key, line }) => ({ key, line })),
    [
      { key: "second", line: 3 },
      { key: "first", line: 1 },
      { key: "third", line: 4 }
    ]
  );
});

test("retains dynamic references as an explicit coverage blocker", () => {
  const scan = scanSource("flags.get(flagName)", "dynamic.ts");
  const inventory = buildInventory(snapshot, [scan]);
  assert.equal(inventory.dynamicReferences.length, 1);
  assert.ok(inventory.flags.every((flag) => flag.certainty === "blocked-by-dynamic-references"));
});

test("ignores call-shaped text in comments, strings, templates and regular expressions", () => {
  const result = scanSource(
    [
      '// flags.get(commentKey)',
      'const message = "flags.isEnabled(\\"string-key\\")";',
      "const template = `flags.get(templateKey)`;",
      "const matcher = /flags\\.get\\(regexKey\\)/;",
      'flags.isEnabled("real-key");'
    ].join("\n"),
    "lexical.ts"
  );
  assert.deepEqual(result.references.map((reference) => reference.key), ["real-key"]);
  assert.equal(result.dynamicReferences.length, 0);
});

test("scans template substitutions while ignoring their literal text", () => {
  const result = scanSource(
    [
      "const literal = `flags.get(templateText)`;",
      'const active = `${flags.isEnabled("finished")}`;',
      "const dynamic = `status: ${flags.get(dynamicKey)}`;"
    ].join("\n"),
    "template.ts"
  );

  assert.deepEqual(result.references.map((reference) => reference.key), ["finished"]);
  assert.equal(result.dynamicReferences.length, 1);
  assert.equal(result.dynamicReferences[0].keyExpression, "dynamicKey");
});

test("keeps scanning after JSX closing tags and apostrophes in JSX text", () => {
  const result = scanSource(
    [
      "<section>",
      "  <h1>Today's offers</h1>",
      '  {flags.isEnabled("finished") ? <Promo /> : null}',
      '  <FeatureFlag name="first"><A /></FeatureFlag>',
      '  <FeatureFlag name="second"><B /></FeatureFlag>',
      "</section>"
    ].join("\n"),
    "page.tsx"
  );
  assert.deepEqual(
    result.references.map(({ key, line }) => ({ key, line })),
    [
      { key: "finished", line: 3 },
      { key: "first", line: 4 },
      { key: "second", line: 5 }
    ]
  );
  assert.equal(result.dynamicReferences.length, 0);
});

test("finds a flag call on the same JSX line as an apostrophe or stray quote", () => {
  const result = scanSource(
    [
      "<p>Today's offers {flags.isEnabled('finished') && <Offer />}</p>",
      '<p>The \'90s {flags.get("active")}</p>',
      "function label() { return'flags.get(hidden)' }"
    ].join("\n"),
    "copy.tsx"
  );
  assert.deepEqual(
    result.references.map(({ key, line }) => ({ key, line })),
    [
      { key: "finished", line: 1 },
      { key: "active", line: 2 }
    ]
  );
  assert.equal(result.dynamicReferences.length, 0);
});

test("keeps a multi-line JSX attribute value as one string", () => {
  const result = scanSource(
    ['<div className="flex', '  gap-2">{flags.get("finished")}</div>'].join("\n"),
    "layout.tsx"
  );
  assert.deepEqual(
    result.references.map(({ key, line }) => ({ key, line })),
    [{ key: "finished", line: 2 }]
  );
});

test("reads component flag names after props that contain JSX or arrow functions", () => {
  const result = scanSource(
    [
      '<FeatureFlag fallback={() => null} name="finished">x</FeatureFlag>',
      '<FeatureFlag fallback={<input name="search" />} name="active">y</FeatureFlag>'
    ].join("\n"),
    "gates.tsx"
  );
  assert.deepEqual(
    result.references.map(({ key, line }) => ({ key, line })),
    [
      { key: "finished", line: 1 },
      { key: "active", line: 2 }
    ]
  );
});

test("finds optional-chained and TypeScript generic flag calls", () => {
  const result = scanSource(
    [
      'flags?.isEnabled("finished");',
      'flags.isEnabled?.("optional-call");',
      'flags.get<boolean>("generic");',
      'flags.variation<Record<string, boolean>>("nested", {});'
    ].join("\n"),
    "calls.ts"
  );
  assert.deepEqual(
    result.references.map(({ key, line }) => ({ key, line })),
    [
      { key: "finished", line: 1 },
      { key: "optional-call", line: 2 },
      { key: "generic", line: 3 },
      { key: "nested", line: 4 }
    ]
  );
  assert.equal(result.dynamicReferences.length, 0);
});

test("does not count a featureFlag helper declaration as a reference", () => {
  const result = scanSource(
    [
      "export function featureFlag(name: string): boolean {",
      "  return client.variation(name, false);",
      "}",
      'featureFlag("finished");'
    ].join("\n"),
    "helpers.ts"
  );
  assert.deepEqual(result.references.map((reference) => reference.key), ["finished"]);
  assert.equal(result.dynamicReferences.length, 0);
});

test("combines archived state, fixed variants and exact code evidence", () => {
  const scan = scanSource('flags.isEnabled("finished")', "checkout.ts");
  const inventory = buildInventory(snapshot, [scan]);
  const finished = inventory.flags.find((flag) => flag.key === "finished");
  assert.equal(finished.candidate, true);
  assert.equal(finished.survivor, "on");
  assert.equal(finished.references[0].file, "checkout.ts");
  assert.equal(inventory.flags.find((flag) => flag.key === "active").candidate, false);
});

test("reports a non-string flag key as a snapshot issue", () => {
  const malformed = structuredClone(snapshot);
  malformed.flags[0].key = 5;
  const inventory = buildInventory(malformed, []);
  assert.equal(inventory.ok, false);
  assert.deepEqual(inventory.issues, ["Every flag requires a non-empty string key."]);
});

test("treats boolean and number variants as named variants", () => {
  const typed = structuredClone(snapshot);
  typed.flags[1].environments = {
    staging: { mode: "fixed", variant: false },
    production: { mode: "fixed", variant: false }
  };
  typed.flags.push({
    key: "numbered",
    lifecycle: "active",
    environments: {
      staging: { mode: "fixed", variant: 0 },
      production: { mode: "fixed", variant: 0 }
    }
  });
  const inventory = buildInventory(typed, []);
  assert.equal(inventory.ok, true);
  assert.deepEqual(
    inventory.flags.map(({ key, survivor, candidate }) => ({ key, survivor, candidate })),
    [
      { key: "finished", survivor: "on", candidate: true },
      { key: "active", survivor: "false", candidate: true },
      { key: "numbered", survivor: "0", candidate: true }
    ]
  );
});

test("reports a fixed environment without a named variant as a snapshot issue", () => {
  const malformed = structuredClone(snapshot);
  malformed.flags[0].environments.staging.variant = "  ";
  malformed.flags[0].environments.production.variant = null;
  malformed.flags[1].environments = {
    staging: { mode: "fixed", variant: { name: "on" } },
    production: { mode: "rules" },
    preview: { mode: "fixed", variant: ["on"] }
  };
  const inventory = buildInventory(malformed, []);
  assert.equal(inventory.ok, false);
  assert.deepEqual(inventory.issues, [
    'Flag "finished" is fixed in "staging" without a named variant.',
    'Flag "finished" is fixed in "production" without a named variant.',
    'Flag "active" is fixed in "staging" without a named variant.',
    'Flag "active" is fixed in "preview" without a named variant.'
  ]);
});

test("reports code keys absent from the supplied snapshot", () => {
  const inventory = buildInventory(snapshot, [
    scanSource('featureFlag("unknown-key")', "unknown.ts")
  ]);
  assert.deepEqual(inventory.unknownCodeKeys.map((entry) => entry.key), ["unknown-key"]);
});

test("renders cautious Markdown with coverage gaps", () => {
  const inventory = buildInventory(snapshot, [
    scanSource('flags.isEnabled("finished"); flags.get(dynamicKey)', "fixture.ts")
  ]);
  const report = renderMarkdown(inventory);
  assert.match(report, /does not declare a flag safe to remove/i);
  assert.match(report, /Dynamic expression/);
  assert.match(report, /fixture\.ts:1/);
});

test("neutralises imported HTML and Markdown in reports", () => {
  const hostileSnapshot = structuredClone(snapshot);
  hostileSnapshot.flags[0].owner = '<img src="https://example.test/track"> **owner**';
  const inventory = buildInventory(hostileSnapshot, [
    scanSource('flags.isEnabled("finished")', "path/<script>.ts")
  ]);
  const report = renderMarkdown(inventory);
  assert.doesNotMatch(report, /<img|<script>/);
  assert.match(report, /&lt;img/);
  assert.match(report, /\\\*\\\*owner\\\*\\\*/);
});

test("rejects unknown command-line options instead of ignoring them", () => {
  const run = (...options) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../src/cli.mjs", import.meta.url)),
        "scan",
        fileURLToPath(new URL("../examples/provider-snapshot.json", import.meta.url)),
        fileURLToPath(new URL("../examples/source", import.meta.url)),
        ...options
      ],
      { encoding: "utf8" }
    );
  assert.equal(run("--format=markdown", "--strict").status, 1);
  for (const options of [["--strcit"], ["--format", "markdown"]]) {
    const result = run(...options);
    assert.equal(result.status, 2);
    assert.match(result.stdout, /Usage:/);
  }
});

test("skips a file over the size limit, reports it and keeps scanning", () => {
  const result = scanTree(
    {
      "source/app.ts": 'flags.isEnabled("finished");',
      "source/vendor.js": `// ${"x".repeat(2_000_001)}`
    },
    "--format=markdown",
    "--strict"
  );
  assert.equal(result.status, 1);
  assert.match(result.stdout, /`app\.ts:1`/);
  assert.match(result.stdout, /Skipped `vendor\.js` because it exceeds the 2 MB scan limit\./);
  assert.match(result.stderr, /Skipping vendor\.js/);
});

test("skips and lists generated folders but still scans src/build", () => {
  const files = {
    "source/app.ts": 'flags.isEnabled("finished");',
    "source/src/build/flags.js": 'flags.isEnabled("active");',
    "source/build/bundle.js": 'flags.get("generated");',
    "source/coverage/report.js": 'flags.get("generated");',
    "source/dist/bundle.js": 'flags.get("generated");',
    "source/node_modules/package/index.js": 'flags.get("generated");',
    "source/out/bundle.js": 'flags.get("generated");',
    "source/packages/web/.next/page.js": 'flags.get("generated");'
  };
  const json = scanTree(files);
  assert.equal(json.status, 0);
  const inventory = JSON.parse(json.stdout);
  assert.deepEqual(
    inventory.flags.map((flag) => [flag.key, flag.references.map((reference) => reference.file)]),
    [
      ["finished", ["app.ts"]],
      ["active", [path.join("src", "build", "flags.js")]]
    ]
  );
  assert.deepEqual(inventory.unknownCodeKeys, []);
  assert.deepEqual(inventory.skippedFolders, [
    "build",
    "coverage",
    "dist",
    "node_modules",
    "out",
    path.join("packages", "web", ".next")
  ]);
  const markdown = scanTree(files, "--format=markdown", "--strict");
  assert.equal(markdown.status, 0);
  assert.match(
    markdown.stdout,
    /Folders skipped as dependencies or generated output: `build`, `coverage`, `dist`/
  );
});

test("scans TypeScript module files with .mts and .cts extensions", () => {
  for (const name of ["module.mts", "common.cts", "LOUD.MTS"]) {
    assert.equal(isSupportedSource(name), true, name);
  }
  assert.equal(isSupportedSource("notes.txt"), false);
});
