import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, "src");

async function collectSourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSourceFiles(fullPath)));
      continue;
    }
    if (entry.name.endsWith(".ts")) {
      files.push(relative(SRC_ROOT, fullPath).replaceAll("\\", "/"));
    }
  }
  return files.sort();
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
}

function extractImportSpecifiers(source: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const specifiers = new Set<string>(
    transpiler.scanImports(source).map((item) => item.path),
  );
  const stripped = stripComments(source);
  for (const match of stripped.matchAll(
    /(?:^|[;\n])\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  )) {
    specifiers.add(match[1]!);
  }
  for (const match of stripped.matchAll(
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
  )) {
    specifiers.add(match[1]!);
  }
  return [...specifiers];
}

describe("@escyezi/zero zero-dependency boundary", () => {
  test("declares no runtime, peer, or optional dependencies in package.json", async () => {
    const manifest = JSON.parse(
      await readFile(join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as Record<string, Record<string, string> | undefined>;

    expect(Object.keys(manifest.dependencies ?? {})).toEqual([]);
    expect(Object.keys(manifest.peerDependencies ?? {})).toEqual([]);
    expect(Object.keys(manifest.optionalDependencies ?? {})).toEqual([]);
  });

  test("production modules only import relative files inside packages/zero/src", async () => {
    const files = await collectSourceFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const relPath of files) {
      const fullPath = join(SRC_ROOT, relPath);
      const source = await readFile(fullPath, "utf8");
      for (const specifier of extractImportSpecifiers(source)) {
        if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
          violations.push(`${relPath} -> ${specifier} (external import)`);
          continue;
        }
        const resolved = resolve(dirname(fullPath), specifier);
        const relTarget = relative(SRC_ROOT, resolved).replaceAll("\\", "/");
        if (relTarget.startsWith("../") || relTarget === "..") {
          violations.push(
            `${relPath} -> ${specifier} (escapes packages/zero/src/)`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });

  test("public index only re-exports layer0, layer1, and layer2 entry facades", async () => {
    const source = await readFile(join(SRC_ROOT, "index.ts"), "utf8");
    expect(extractImportSpecifiers(source).sort()).toEqual([
      "./layer0/index.ts",
      "./layer1/index.ts",
      "./layer2/index.ts",
    ]);
  });

  test("public index exports exactly the expected per-layer runtime symbols", async () => {
    const [layer0Api, layer1Api, layer2Api, publicApi] = await Promise.all([
      import("../../src/layer0/index.ts"),
      import("../../src/layer1/index.ts"),
      import("../../src/layer2/index.ts"),
      import("../../src/index.ts"),
    ]);

    const expectedLayer0 = [
      "defineDynamicPlugin",
      "defineService",
      "defineStaticPlugin",
    ];
    const expectedLayer1 = ["ZeroError", "createHost"];
    const expectedLayer2 = [
      "EventBusError",
      "PipelineError",
      "ScopedError",
      "createDerived",
      "createEventBus",
      "createPipeline",
      "createScopedList",
      "createScopedMap",
      "defineEventBus",
      "defineKeyedRegistry",
      "defineListRegistry",
      "definePipeline",
      "passthrough",
    ];

    expect(Object.keys(layer0Api).sort()).toEqual(expectedLayer0);
    expect(Object.keys(layer1Api).sort()).toEqual(expectedLayer1);
    expect(Object.keys(layer2Api).sort()).toEqual(expectedLayer2);
    expect(Object.keys(publicApi).sort()).toEqual(
      [...expectedLayer0, ...expectedLayer1, ...expectedLayer2].sort(),
    );
  });
});
