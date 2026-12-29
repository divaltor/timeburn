import { exit } from "node:process";

const MANIFEST_PATH = "manifest.json";
const PACKAGE_PATH = "package.json";
const VERSIONS_PATH = "versions.json";
const STYLES_PATH = "styles.css";

interface CheckIssue {
  file: string;
  line?: number;
  message: string;
}

const CSS_RULES: readonly { pattern: RegExp; message: string }[] = [
  {
    pattern: /:has\(/u,
    message: "Avoid :has() — Obsidian scanner warns on broad selector invalidation.",
  },
  {
    pattern: /!important\b/iu,
    message: "Avoid !important — increase selector specificity or use CSS variables instead.",
  },
  {
    pattern: /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(/iu,
    message: "Avoid hardcoded colors — use Obsidian CSS variables instead.",
  },
];

function stripCssComments(source: string): string {
  return source.replaceAll(/\/\*[\s\S]*?\*\//gu, (match) => match.replaceAll(/[^\n]/gu, " "));
}

function readJsonRecord(raw: string): Map<string, string> {
  const parsed: unknown = JSON.parse(raw);
  const result = new Map<string, string>();

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return result;
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      result.set(key, value);
    }
  }

  return result;
}

async function checkStyles(issues: CheckIssue[]): Promise<void> {
  const file = Bun.file(STYLES_PATH);

  if (!(await file.exists())) return;

  const cleaned = stripCssComments(await file.text());
  const lines = cleaned.split(/\r?\n/u);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    for (const rule of CSS_RULES) {
      if (rule.pattern.test(line)) {
        issues.push({ file: STYLES_PATH, line: i + 1, message: rule.message });
      }
    }
  }
}

async function checkManifestAndLicense(issues: CheckIssue[]): Promise<void> {
  if (!(await Bun.file("LICENSE").exists())) {
    issues.push({ file: "LICENSE", message: "Missing LICENSE file required for Obsidian plugins." });
  }

  const manifest = readJsonRecord(await Bun.file(MANIFEST_PATH).text());
  const pkg = readJsonRecord(await Bun.file(PACKAGE_PATH).text());
  const versions = readJsonRecord(await Bun.file(VERSIONS_PATH).text());

  for (const key of ["id", "name", "version", "minAppVersion", "description", "author"]) {
    const val = manifest.get(key);

    if (val === undefined || val.trim().length === 0) {
      issues.push({ file: MANIFEST_PATH, message: `Field "${key}" must be a non-empty string.` });
    }
  }

  const desc = manifest.get("description")?.trim();

  if (desc !== undefined) {
    if (desc.length > 250) {
      issues.push({ file: MANIFEST_PATH, message: `Description is ${desc.length} chars (max 250).` });
    }

    if (!desc.endsWith(".")) {
      issues.push({ file: MANIFEST_PATH, message: "Description should end with a period." });
    }

    if (/^this\s+(?:is\s+a\s+)?plugin\b/iu.test(desc)) {
      issues.push({
        file: MANIFEST_PATH,
        message: 'Avoid starting description with "This plugin / This is a plugin".',
      });
    }
  }

  const manifestVersion = manifest.get("version");
  const pkgVersion = pkg.get("version");
  const minAppVersion = manifest.get("minAppVersion");

  if (manifestVersion !== undefined && pkgVersion !== undefined && manifestVersion !== pkgVersion) {
    issues.push({
      file: MANIFEST_PATH,
      message: `Version mismatch: ${MANIFEST_PATH} (${manifestVersion}) !== ${PACKAGE_PATH} (${pkgVersion}).`,
    });
  }

  if (manifestVersion !== undefined && minAppVersion !== undefined && versions.get(manifestVersion) !== minAppVersion) {
    issues.push({
      file: VERSIONS_PATH,
      message: `Expected ${VERSIONS_PATH}["${manifestVersion}"] === "${minAppVersion}".`,
    });
  }
}

async function main(): Promise<void> {
  const issues: CheckIssue[] = [];

  await checkStyles(issues);
  await checkManifestAndLicense(issues);

  if (issues.length > 0) {
    for (const issue of issues) {
      const loc = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`;
      console.error(`obsidian-check: ${loc}: ${issue.message}`);
    }

    exit(1);
  }

  console.info("obsidian-check: styles.css, manifest.json, versions.json, and LICENSE passed");
}

await main();
