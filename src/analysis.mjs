export function validateSnapshot(input) {
  const snapshot = structuredClone(input);
  const issues = [];
  if (!snapshot?.capturedAt || Number.isNaN(Date.parse(snapshot.capturedAt))) {
    issues.push("Snapshot capturedAt must be an ISO-compatible date.");
  }
  if (!Array.isArray(snapshot?.environments) || snapshot.environments.length === 0) {
    issues.push("Snapshot must list at least one environment.");
  }
  if (!Array.isArray(snapshot?.flags)) {
    issues.push("Snapshot flags must be an array.");
    return { snapshot, issues };
  }
  const keys = new Set();
  for (const flag of snapshot.flags) {
    if (typeof flag?.key !== "string" || !flag.key.trim()) {
      issues.push("Every flag requires a non-empty string key.");
      continue;
    }
    if (keys.has(flag.key)) issues.push(`Duplicate flag key "${flag.key}".`);
    keys.add(flag.key);
    if (!["active", "archived"].includes(flag.lifecycle)) {
      issues.push(`Flag "${flag.key}" has invalid lifecycle "${flag.lifecycle}".`);
    }
    if (!flag.environments || typeof flag.environments !== "object") {
      issues.push(`Flag "${flag.key}" requires environment state.`);
      continue;
    }
    for (const [environment, state] of Object.entries(flag.environments)) {
      if (state?.mode !== "fixed") continue;
      const { variant } = state;
      if (typeof variant === "boolean" || Number.isFinite(variant)) {
        // Boolean and number variations are named by their string form, such as "false".
        state.variant = String(variant);
      } else if (typeof variant !== "string" || !variant.trim()) {
        issues.push(`Flag "${flag.key}" is fixed in "${environment}" without a named variant.`);
      }
    }
  }
  return { snapshot, issues };
}

function fixedVariant(flag, environments) {
  const states = environments.map((environment) => flag.environments?.[environment]);
  if (states.some((state) => !state || state.mode !== "fixed" || !state.variant)) return null;
  const variants = new Set(states.map((state) => state.variant));
  return variants.size === 1 ? [...variants][0] : null;
}

export function buildInventory(snapshotInput, scanResults, { skippedFolders = [] } = {}) {
  const { snapshot, issues } = validateSnapshot(snapshotInput);
  if (issues.length > 0) return { ok: false, issues, flags: [], unknownCodeKeys: [] };
  const references = scanResults.flatMap((result) => result.references);
  const dynamicReferences = scanResults.flatMap((result) => result.dynamicReferences);
  const skippedFiles = scanResults.flatMap((result) => result.skippedFiles ?? []);
  const byKey = new Map();
  for (const reference of references) {
    if (!byKey.has(reference.key)) byKey.set(reference.key, []);
    byKey.get(reference.key).push(reference);
  }
  const providerKeys = new Set(snapshot.flags.map((flag) => flag.key));
  const flags = snapshot.flags.map((flag) => {
    const codeReferences = byKey.get(flag.key) ?? [];
    const survivor = fixedVariant(flag, snapshot.environments);
    const reasons = [];
    if (flag.lifecycle === "archived") reasons.push("archived in supplied snapshot");
    if (survivor) reasons.push(`fixed to "${survivor}" in every supplied environment`);
    if (codeReferences.length === 0) reasons.push("no supported static code references found");
    const candidate = flag.lifecycle === "archived" || Boolean(survivor);
    const certainty =
      dynamicReferences.length > 0
        ? "blocked-by-dynamic-references"
        : candidate
          ? "review-candidate"
          : "active";
    return {
      key: flag.key,
      lifecycle: flag.lifecycle,
      owner: flag.owner ?? null,
      lastChangedAt: flag.lastChangedAt ?? null,
      survivor,
      candidate,
      certainty,
      reasons,
      references: codeReferences
    };
  });
  return {
    ok: true,
    issues: [],
    snapshot: {
      capturedAt: snapshot.capturedAt,
      environments: snapshot.environments
    },
    flags,
    dynamicReferences,
    skippedFiles,
    skippedFolders,
    unknownCodeKeys: [...byKey.keys()]
      .filter((key) => !providerKeys.has(key))
      .sort()
      .map((key) => ({ key, references: byKey.get(key) }))
  };
}

function escapeMarkdown(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/([\\`*_[\]{}()#+.!|-])/g, "\\$1")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ");
}

function inlineCode(value) {
  return `\`${String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("`", "&#96;")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")}\``;
}

export function renderMarkdown(inventory) {
  const lines = [
    "# Feature flag retirement inventory",
    "",
    `Snapshot captured: ${escapeMarkdown(inventory.snapshot.capturedAt)}`,
    "",
    `Environments represented: ${inventory.snapshot.environments.map(escapeMarkdown).join(", ")}`,
    "",
    "This report is evidence for human review. It does not declare a flag safe to remove.",
    ""
  ];
  if (inventory.skippedFolders.length > 0) {
    lines.push(
      `Folders skipped as dependencies or generated output: ${inventory.skippedFolders.map(inlineCode).join(", ")}`,
      ""
    );
  }
  for (const flag of inventory.flags) {
    lines.push(`## ${inlineCode(flag.key)}`, "");
    lines.push(`- Lifecycle: ${escapeMarkdown(flag.lifecycle)}`);
    lines.push(`- Classification: ${escapeMarkdown(flag.certainty)}`);
    lines.push(`- Surviving variant: ${escapeMarkdown(flag.survivor ?? "not established")}`);
    lines.push(`- Static references: ${flag.references.length}`);
    lines.push(`- Owner: ${escapeMarkdown(flag.owner ?? "not supplied")}`);
    if (flag.reasons.length > 0) {
      lines.push(`- Evidence: ${flag.reasons.map(escapeMarkdown).join("; ")}`);
    }
    if (flag.references.length > 0) {
      lines.push("", "References:");
      for (const reference of flag.references) {
        lines.push(
          `- ${inlineCode(`${reference.file}:${reference.line}`)} (${escapeMarkdown(reference.kind)})`
        );
      }
    }
    lines.push("");
  }
  lines.push("## Coverage gaps", "");
  if (
    inventory.dynamicReferences.length === 0 &&
    inventory.unknownCodeKeys.length === 0 &&
    inventory.skippedFiles.length === 0
  ) {
    lines.push("No dynamic or provider-unknown references were found by the supported scanner.");
  } else {
    for (const reference of inventory.dynamicReferences) {
      lines.push(
        `- Dynamic expression at ${inlineCode(`${reference.file}:${reference.line}`)}: ${inlineCode(reference.keyExpression)}`
      );
    }
    for (const unknown of inventory.unknownCodeKeys) {
      lines.push(`- Code key ${inlineCode(unknown.key)} is absent from the supplied snapshot.`);
    }
    for (const skipped of inventory.skippedFiles) {
      lines.push(`- Skipped ${inlineCode(skipped.file)} because it ${escapeMarkdown(skipped.reason)}.`);
    }
  }
  return `${lines.join("\n")}\n`;
}
