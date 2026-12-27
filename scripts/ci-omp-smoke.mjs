import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ompVersion = process.env.OMP_VERSION?.trim() || process.argv[2] || "latest";

function run(cmd, args, options = {}) {
  const { cwd = repoRoot, env = process.env } = options;
  return new Promise((resolveRun, rejectRun) => {
    // Pass stdin: "ignore" so CLIs like `omp -p` that read piped stdin until EOF
    // do not block waiting on an open parent pipe.
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(new Error(`Command timed out after 180s: ${cmd} ${args.join(" ")}`));
    }, 180_000);
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectRun(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code !== 0) {
        rejectRun(
          new Error(`Command exited with code ${code}: ${cmd} ${args.join(" ")}\n${stderr}`),
        );
        return;
      }
      resolveRun({ stdout, stderr });
    });
  });
}

function readRequestBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

function startMockKimiServer() {
  const requests = [];
  const server = createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "kimi-for-coding",
              display_name: "Kimi for Coding",
              context_length: 262144,
            },
          ],
        }),
      );
      return;
    }

    if (pathname.endsWith("/plugins/marketplace")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ plugins: [] }));
      return;
    }

    const rawBody = await readRequestBody(req);
    const body = rawBody ? JSON.parse(rawBody) : {};
    requests.push({ pathname, headers: req.headers, body });

    if (pathname.endsWith("/messages")) {
      const sse = [
        "event: message_start",
        `data: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "kimi-for-coding",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        })}`,
        "",
        "event: content_block_start",
        `data: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })}`,
        "",
        "event: content_block_delta",
        `data: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "PONG_ANTHROPIC" },
        })}`,
        "",
        "event: content_block_stop",
        `data: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
        "",
        "event: message_delta",
        `data: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 2 },
        })}`,
        "",
        "event: message_stop",
        `data: ${JSON.stringify({ type: "message_stop" })}`,
        "",
      ].join("\n");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse);
      return;
    }

    if (pathname.endsWith("/responses")) {
      const msgItem = {
        id: "item_1",
        type: "message",
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: "PONG_RESPONSES", annotations: [] }],
      };
      const respObj = {
        id: "resp_1",
        object: "response",
        status: "completed",
        model: "kimi-for-coding",
        output: [msgItem],
        usage: {
          input_tokens: 5,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 2,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 7,
        },
      };
      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { ...respObj, status: "in_progress", output: [] } })}\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...msgItem, status: "in_progress", content: [] } })}\n`,
        `event: response.content_part.added\ndata: ${JSON.stringify({ type: "response.content_part.added", item_id: "item_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })}\n`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "item_1", output_index: 0, content_index: 0, delta: "PONG_RESPONSES" })}\n`,
        `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", item_id: "item_1", output_index: 0, content_index: 0, text: "PONG_RESPONSES" })}\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: msgItem })}\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: respObj })}\n`,
      ].join("\n");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse);
      return;
    }

    const sse = [
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "kimi-for-coding",
        choices: [
          { index: 0, delta: { role: "assistant", content: "PONG_OPENAI" }, finish_reason: null },
        ],
      })}`,
      "",
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion.chunk",
        created: 1,
        model: "kimi-for-coding",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sse);
  });

  return new Promise((resolveServer, rejectServer) => {
    server.once("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolveServer({
        port,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

const tmpRoot = mkdtempSync(join(tmpdir(), "kimi-omp-smoke-"));
try {
  const pkgDir = join(tmpRoot, "pkg");
  const hostDir = join(tmpRoot, "omp-host");
  const homeDir = join(tmpRoot, "home");
  mkdirSync(pkgDir, { recursive: true });
  mkdirSync(hostDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });

  console.log("[omp-smoke] packing extension tarball...");
  await run("npm", ["pack", "--silent", "--pack-destination", tmpRoot]);
  const tarball = readdirSync(tmpRoot).find((file) => file.endsWith(".tgz"));
  assert.ok(tarball, "expected npm pack to produce a .tgz archive");
  await run("tar", ["-xzf", join(tmpRoot, tarball), "-C", pkgDir, "--strip-components=1"]);

  // Strip peerDependencies and devDependencies from the unpacked manifest so
  // `bun install --production` installs only runtime deps, forcing omp's own
  // bundled legacy-pi shims to satisfy every @earendil-works/* import.
  const unpackedPkgJsonPath = join(pkgDir, "package.json");
  const unpackedManifest = JSON.parse(readFileSync(unpackedPkgJsonPath, "utf8"));
  delete unpackedManifest.peerDependencies;
  delete unpackedManifest.devDependencies;
  writeFileSync(unpackedPkgJsonPath, `${JSON.stringify(unpackedManifest, null, 2)}\n`, "utf8");
  await run("bun", ["install", "--production"], { cwd: pkgDir });
  for (const hostPkg of ["pi-ai", "pi-coding-agent", "pi-tui"]) {
    rmSync(join(pkgDir, "node_modules", "@earendil-works", hostPkg), {
      recursive: true,
      force: true,
    });
  }
  assert.equal(
    existsSync(join(pkgDir, "node_modules", "@earendil-works", "pi-tui")),
    false,
    "expected no @earendil-works/pi-tui in unpacked runtime dependencies",
  );

  console.log(`[omp-smoke] installing @oh-my-pi/pi-coding-agent@${ompVersion}...`);
  await run("bun", ["init", "-y"], { cwd: hostDir });
  await run("bun", ["add", `@oh-my-pi/pi-coding-agent@${ompVersion}`], { cwd: hostDir });

  const ompBin = join(
    hostDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "omp.cmd" : "omp",
  );
  const ompEnv = { ...process.env, HOME: homeDir };

  const versionOut = await run(ompBin, ["--version"], { cwd: hostDir, env: ompEnv });
  console.log(`[omp-smoke] host version: ${versionOut.stdout.trim()}`);

  // Enable all three Kimi tools to exercise defineTool, pi-schema conversion, and registerTool.
  const kimiConfigPath = join(homeDir, ".pi", "providers", "kimi-coding", "config.json");
  mkdirSync(dirname(kimiConfigPath), { recursive: true });
  writeFileSync(
    kimiConfigPath,
    JSON.stringify({
      tools: {
        moonshot_search: { enabled: true, default_collapsed: true },
        moonshot_fetch: { enabled: true, default_collapsed: true },
        kimi_datasource: { enabled: true, default_collapsed: true },
      },
    }),
    "utf8",
  );

  console.log("[omp-smoke] installing and validating extension in omp...");
  await run(ompBin, ["install", pkgDir], { cwd: hostDir, env: ompEnv });
  const doctorOut = await run(ompBin, ["plugin", "doctor"], { cwd: hostDir, env: ompEnv });
  console.log(doctorOut.stdout.trim());
  assert.match(doctorOut.stdout, /0 errors/);

  const mockServer = await startMockKimiServer();
  try {
    const cases = [
      { protocol: "openai", expectedText: "PONG_OPENAI", expectedPath: "/v1/chat/completions" },
      { protocol: "anthropic", expectedText: "PONG_ANTHROPIC", expectedPath: "/v1/messages" },
      { protocol: "responses", expectedText: "PONG_RESPONSES", expectedPath: "/v1/responses" },
    ];

    for (const testCase of cases) {
      const baseUrl =
        testCase.protocol === "anthropic"
          ? `http://127.0.0.1:${mockServer.port}`
          : `http://127.0.0.1:${mockServer.port}/v1`;
      const beforeCount = mockServer.requests.length;
      const { stdout } = await run(
        ompBin,
        ["-p", "ping", "--model", "kimi-coding/kimi-for-coding"],
        {
          cwd: hostDir,
          env: {
            ...ompEnv,
            KIMI_API_KEY: "test-mock-key",
            KIMI_CODE_PROTOCOL: testCase.protocol,
            KIMI_CODE_BASE_URL: baseUrl,
          },
        },
      );
      assert.ok(
        stdout.includes(testCase.expectedText),
        `expected ${testCase.protocol} response to contain ${testCase.expectedText}, got: ${stdout}`,
      );
      const captured = mockServer.requests[beforeCount];
      assert.ok(captured, `expected mock server to capture ${testCase.protocol} request`);
      assert.equal(captured.pathname, testCase.expectedPath);
      assert.equal(captured.headers["x-msh-platform"], "pi");
      // omp 19 mounts discoverable extension tools into the system prompt / tool
      // roster rather than top-level wire tool definitions; assert all three
      // configured Kimi tools were registered, activated, and advertised.
      const serializedPayload = JSON.stringify(captured.body);
      for (const expectedTool of ["moonshot_search", "moonshot_fetch", "kimi_datasource"]) {
        assert.ok(
          serializedPayload.includes(expectedTool),
          `expected ${expectedTool} to be advertised in ${testCase.protocol} payload`,
        );
      }
      console.log(`[omp-smoke] ${testCase.protocol}: OK (${captured.pathname})`);
    }
  } finally {
    await mockServer.close();
  }
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
