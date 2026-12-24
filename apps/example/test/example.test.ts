import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const command = [process.execPath, join(root, "main.ts")];
let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "half-example-"));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

async function run(input: string, config?: string) {
  const file = config === undefined ? "" : join(cwd, "custom.toml");
  if (config !== undefined) await Bun.write(file, config);
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    cwd,
    env: { ...process.env, CONFIG_FILE: file },
    stdin: Buffer.from(input),
    timeout: 5000,
  });
  return { exitCode, output: stdout.toString(), error: stderr.toString() };
}

test("the real CLI composes plugins from its entry directory and drains on exit", async () => {
  const { exitCode, output, error } = await run(
    "help ping\nhi Half\np\nping\nreset\nstats\nabout\nexit\nhello\n",
  );
  expect(error).toBe("");
  expect(exitCode).toBe(0);
  expect(output.trim().split("\n")).toEqual([
    expect.stringContaining("已启动"),
    "ping [counter]  计数增加 1",
    "你好，Half！",
    "1",
    "2",
    "0",
    "已执行 5 条命令",
    `Half example  ${root}`,
    "已执行 6 条命令",
    "再见！",
    "Half example 已停止。",
  ]);
});

test("CONFIG_FILE replaces the default file, defaults apply, and EOF stops the app", async () => {
  const { exitCode, output, error } = await run(
    "hi\nhello\nping\nabout\nstats\n",
    `
[plugins]
stats = false
[greeting]
prefix = "欢迎"
[counter]
start = 10
step = 3
`,
  );
  expect(exitCode).toBe(0);
  expect(error).toBe("");
  expect(output).toContain("未知命令 hi\n欢迎，世界！\n13\n");
  expect(output).toContain("统计已关闭\n未知命令 stats\nHalf example 已停止。");
});

test("disabled plugins contribute neither validation nor commands", async () => {
  const { exitCode, output } = await run(
    "help\naliases\nping\n",
    `
[plugins]
counter = false
[counter]
step = -1
[aliases]
hi = "hello"
p = "ping"
`,
  );
  expect(exitCode).toBe(0);
  expect(output).not.toContain("reset");
  expect(output).toContain("hi → hello");
  expect(output).not.toContain("p → ping");
  expect(output).toContain("未知命令 ping");
});

test.each([
  ['[counter]\nstep = "private-value"', "counter.step expected number"],
  ["[counter]\nstep = -1", "counter.step expected >=1"],
  ['[counter]\nstep = "private-value', "Invalid TOML"],
])(
  "invalid configuration prevents startup without printing input (%#)",
  async (config, message) => {
    const { exitCode, output, error } = await run("ping\n", config);
    expect(exitCode).not.toBe(0);
    expect(output).not.toContain("已启动");
    expect(error).toContain(message);
    expect(error).not.toContain("private-value");
  },
);

test.each(["SIGINT", "SIGTERM"] as const)(
  "%s stops a running application with stdin open",
  async (signal) => {
    const child = Bun.spawn(command, {
      cwd,
      env: { ...process.env, CONFIG_FILE: "config.toml" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      let output = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        output += decoder.decode(chunk, { stream: true });
        if (output.includes("已启动") && !child.killed) child.kill(signal);
      }
      expect(await child.exited).toBe(0);
      expect(output).toContain("Half example 已停止。");
      expect(await new Response(child.stderr).text()).toBe("");
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill();
    }
  },
);
