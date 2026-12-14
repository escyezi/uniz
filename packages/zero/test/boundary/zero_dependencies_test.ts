import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SRC_ROOT = join(PACKAGE_ROOT, "src");
const SHERIFF_BIN = join(PACKAGE_ROOT, "node_modules/.bin/sheriff");

interface SheriffExportEntry {
  readonly module: string;
  readonly moduleType: string;
  readonly tags: readonly string[];
  readonly imports: readonly string[];
  readonly unresolvedImports: readonly string[];
  readonly externalLibraries: readonly string[];
}

function runSheriff(
  cwd: string,
  args: readonly string[],
): { readonly exitCode: number; readonly output: string } {
  const proc = Bun.spawnSync([SHERIFF_BIN, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = Buffer.from(proc.stdout).toString("utf8");
  const stderr = Buffer.from(proc.stderr).toString("utf8");
  return {
    exitCode: proc.exitCode,
    output: `${stdout}${stderr}`,
  };
}

async function withSheriffFixture(
  files: Readonly<Record<string, string>>,
  run: (dir: string) => void,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "zero-sheriff-"));
  try {
    const [tsconfig, sheriffConfig] = await Promise.all([
      readFile(join(PACKAGE_ROOT, "tsconfig.json"), "utf8"),
      readFile(join(PACKAGE_ROOT, "sheriff.config.ts"), "utf8"),
    ]);
    await writeFile(join(dir, "tsconfig.json"), tsconfig);
    await writeFile(join(dir, "sheriff.config.ts"), sheriffConfig);
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(dir, relPath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content);
    }
    run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function createValidLayerFixture(
  overrides: Readonly<Record<string, string>> = {},
): Record<string, string> {
  return {
    "src/index.ts": [
      'export * from "./layer0/index.ts";',
      'export * from "./layer1/index.ts";',
      'export * from "./layer2/index.ts";',
    ].join("\n"),
    "src/layer0/service.ts": "export const token = 0;\n",
    "src/layer0/index.ts": 'export { token } from "./service.ts";\n',
    "src/layer1/internal.ts":
      'import { token } from "../layer0/index.ts";\nexport const internalVal = token + 1;\n',
    "src/layer1/host.ts":
      'import { internalVal } from "./internal.ts";\nexport const hostVal = internalVal;\n',
    "src/layer1/index.ts": 'export { hostVal } from "./host.ts";\n',
    "src/layer2/scoped/internal.ts":
      'import { token } from "../../layer0/index.ts";\nexport const scopedSecret = token + 2;\n',
    "src/layer2/scoped/index.ts":
      'export { scopedSecret as scopedPublic } from "./internal.ts";\n',
    "src/layer2/consumer/index.ts": [
      'import { token } from "../../layer0/index.ts";',
      'import { hostVal } from "../../layer1/index.ts";',
      'import { scopedPublic } from "../scoped/index.ts";',
      "export const kitVal = token + hostVal + scopedPublic;",
    ].join("\n"),
    "src/layer2/index.ts": [
      'export { scopedPublic } from "./scoped/index.ts";',
      'export { kitVal } from "./consumer/index.ts";',
    ].join("\n"),
    ...overrides,
  };
}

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

  test("public index exports exactly the 5 minimal runtime symbols", async () => {
    const publicApi = await import("../../src/index.ts");
    expect(Object.keys(publicApi).sort()).toEqual([
      "ZeroError",
      "createHost",
      "defineDynamicPlugin",
      "defineService",
      "defineStaticPlugin",
    ]);
  });
});

describe("@escyezi/zero Sheriff architecture boundaries", () => {
  test("verifies real packages/zero cleanly and resolves all layer modules without unresolved imports", () => {
    const verify = runSheriff(PACKAGE_ROOT, ["verify"]);
    expect(verify.exitCode).toBe(0);
    expect(verify.output).toContain("No issues found");

    const exported = runSheriff(PACKAGE_ROOT, ["export"]);
    expect(exported.exitCode).toBe(0);
    const graph = JSON.parse(exported.output) as Record<
      string,
      SheriffExportEntry
    >;

    expect(graph["src/index.ts"]?.module).toBe("src");
    expect(graph["src/index.ts"]?.tags).toEqual(["public"]);
    expect(graph["src/layer0/index.ts"]?.module).toBe("src/layer0");
    expect(graph["src/layer0/index.ts"]?.tags).toEqual(["layer:0"]);
    expect(graph["src/layer1/index.ts"]?.module).toBe("src/layer1");
    expect(graph["src/layer1/index.ts"]?.tags).toEqual(["layer:1"]);
    expect(graph["src/layer2/index.ts"]?.module).toBe("src/layer2");
    expect(graph["src/layer2/index.ts"]?.tags).toEqual(["layer:2"]);

    for (const [file, info] of Object.entries(graph)) {
      expect(info.unresolvedImports, `${file} unresolved imports`).toEqual([]);
      expect(info.externalLibraries, `${file} external libraries`).toEqual([]);
    }
  });

  test("allows valid layered and layer2 sub-module barrel imports", async () => {
    await withSheriffFixture(createValidLayerFixture(), (dir) => {
      const result = runSheriff(dir, ["verify"]);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("No issues found");
    });
  });

  test("rejects layer0 importing layer1", async () => {
    await withSheriffFixture(
      createValidLayerFixture({
        "src/layer0/service.ts":
          'import { hostVal } from "../layer1/index.ts";\nexport const token = hostVal;\n',
      }),
      (dir) => {
        const result = runSheriff(dir, ["verify"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.output).toContain("Dependency Rule Violations");
        expect(result.output).toContain("from tag layer:0 to tags layer:1");
      },
    );
  });

  test("rejects layer1 importing layer2", async () => {
    await withSheriffFixture(
      createValidLayerFixture({
        "src/layer1/host.ts":
          'import { kitVal } from "../layer2/index.ts";\nexport const hostVal = kitVal;\n',
      }),
      (dir) => {
        const result = runSheriff(dir, ["verify"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.output).toContain("Dependency Rule Violations");
        expect(result.output).toContain("from tag layer:1 to tags layer:2");
      },
    );
  });

  test("rejects layer2 back-importing public src/index.ts", async () => {
    await withSheriffFixture(
      createValidLayerFixture({
        "src/layer2/consumer/index.ts":
          'import { token } from "../../index.ts";\nexport const kitVal = token;\n',
      }),
      (dir) => {
        const result = runSheriff(dir, ["verify"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.output).toContain("Dependency Rule Violations");
        expect(result.output).toContain("from tag layer:2 to tags public");
      },
    );
  });

  test("rejects deep imports across layer0, layer1, layer2 sub-modules, and public entry", async () => {
    const cases: readonly {
      readonly name: string;
      readonly override: Readonly<Record<string, string>>;
      readonly expectedFile: string;
    }[] = [
      {
        name: "layer1 -> layer0 internal",
        override: {
          "src/layer1/internal.ts":
            'import { token } from "../layer0/service.ts";\nexport const internalVal = token + 1;\n',
        },
        expectedFile: "src/layer1/internal.ts",
      },
      {
        name: "layer2 -> layer1 internal",
        override: {
          "src/layer2/consumer/index.ts":
            'import { internalVal } from "../../layer1/internal.ts";\nexport const kitVal = internalVal;\n',
        },
        expectedFile: "src/layer2/consumer/index.ts",
      },
      {
        name: "layer2 sub-module -> peer internal",
        override: {
          "src/layer2/consumer/index.ts":
            'import { scopedSecret } from "../scoped/internal.ts";\nexport const kitVal = scopedSecret;\n',
        },
        expectedFile: "src/layer2/consumer/index.ts",
      },
      {
        name: "public index -> layer1 internal",
        override: {
          "src/index.ts": [
            'export * from "./layer0/index.ts";',
            'export * from "./layer1/internal.ts";',
            'export * from "./layer2/index.ts";',
          ].join("\n"),
        },
        expectedFile: "src/index.ts",
      },
    ];

    for (const testCase of cases) {
      await withSheriffFixture(
        createValidLayerFixture(testCase.override),
        (dir) => {
          const result = runSheriff(dir, ["verify"]);
          expect(result.exitCode, testCase.name).not.toBe(0);
          expect(result.output, testCase.name).toContain(
            "Encapsulation Violations",
          );
          expect(result.output, testCase.name).toContain(testCase.expectedFile);
        },
      );
    }
  });
});
