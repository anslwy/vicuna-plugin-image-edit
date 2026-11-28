import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_BIN = path.join(REPO_ROOT, "bin", "vicuna-mcp-image-edit.mjs");

// Minimal valid 1x1 PNGs (distinct bytes so we can distinguish input vs output)
const INPUT_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const OUTPUT_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const INPUT_PNG_BUF = Buffer.from(INPUT_PNG_B64, "base64");
const OUTPUT_PNG_BUF = Buffer.from(OUTPUT_PNG_B64, "base64");

let mockServer;
let mockBaseUrl;
let recordedRequests = [];
let workDir;
let inputImagePath;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function startMcpClient(extraEnv = {}) {
  const env = { ...process.env };
  delete env.GEMINI_API_KEY;
  delete env.OPENAI_API_KEY;
  delete env.GEMINI_API_BASE;
  delete env.OPENAI_API_BASE;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, [SERVER_BIN], {
    stdio: ["pipe", "pipe", "pipe"],
    env
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let stderr = "";

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve } = pending.get(msg.id);
      pending.delete(msg.id);
      resolve(msg);
    }
  });

  let nextId = 1;

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}. stderr: ${stderr}`));
      }, 10000);

      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        }
      });

      const payload = { jsonrpc: "2.0", id, method };
      if (params !== undefined) payload.params = params;
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async function close() {
    rl.close();
    child.stdin.end();
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", resolve);
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2000);
    });
  }

  return { request, notify, close };
}

before(async () => {
  const baseTmp = process.env.TMPDIR || REPO_ROOT;
  workDir = await fs.mkdtemp(path.join(baseTmp, "vicuna-image-edit-test-"));
  inputImagePath = path.join(workDir, "photo.png");
  await fs.writeFile(inputImagePath, INPUT_PNG_BUF);

  mockServer = http.createServer(async (req, res) => {
    const body = await readBody(req);
    recordedRequests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body
    });

    if (
      req.method === "POST" &&
      req.url === "/v1beta/models/gemini-2.5-flash-image:generateContent"
    ) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Painted in Studio Ghibli watercolor style." },
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: OUTPUT_PNG_B64
                    }
                  }
                ]
              }
            }
          ]
        })
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1/images/edits") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          output_format: "png",
          data: [{ b64_json: OUTPUT_PNG_B64 }]
        })
      );
      return;
    }

    if (req.method === "POST" && req.url === "/v1/images/generations") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          output_format: "png",
          data: [{ b64_json: OUTPUT_PNG_B64 }]
        })
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.url}` } }));
  });

  await new Promise((resolve) => {
    mockServer.listen(0, "127.0.0.1", resolve);
  });
  const addr = mockServer.address();
  mockBaseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (mockServer) {
    await new Promise((resolve) => mockServer.close(resolve));
  }
  if (workDir) {
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test("MCP initialize, ping, and tools/list", async () => {
  const client = startMcpClient();
  try {
    const initRes = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.0.1" }
    });
    assert.equal(initRes.result.protocolVersion, "2024-11-05");
    assert.equal(initRes.result.serverInfo.name, "vicuna-mcp-image-edit");
    assert.ok(initRes.result.capabilities.tools);

    client.notify("notifications/initialized");

    const pingRes = await client.request("ping");
    assert.deepEqual(pingRes.result, {});

    const listRes = await client.request("tools/list");
    const names = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["edit_image", "generate_image"]);
  } finally {
    await client.close();
  }
});

test("returns a clear friendly error when no API key is set", async () => {
  const client = startMcpClient();
  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const editRes = await client.request("tools/call", {
      name: "edit_image",
      arguments: {
        image_path: inputImagePath,
        prompt: "Convert this photo into Studio Ghibli watercolor anime art"
      }
    });
    assert.equal(editRes.result.isError, true);
    assert.match(
      editRes.result.content[0].text,
      /Vicuna Settings -> Plugins -> Image Edit -> Configure/
    );

    const genRes = await client.request("tools/call", {
      name: "generate_image",
      arguments: { prompt: "A peaceful hillside cottage" }
    });
    assert.equal(genRes.result.isError, true);
    assert.match(
      genRes.result.content[0].text,
      /Vicuna Settings -> Plugins -> Image Edit -> Configure/
    );
  } finally {
    await client.close();
  }
});

test("Gemini edit_image and generate_image save PNG and return text + image block", async () => {
  recordedRequests = [];
  const client = startMcpClient({
    GEMINI_API_KEY: "test-gemini-key",
    GEMINI_API_BASE: mockBaseUrl
  });

  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const editOut = path.join(workDir, "gemini-edited.png");
    const editRes = await client.request("tools/call", {
      name: "edit_image",
      arguments: {
        image_path: inputImagePath,
        prompt: "Convert this photo into Studio Ghibli watercolor anime art",
        output_path: editOut
      }
    });

    assert.notEqual(editRes.result.isError, true);
    assert.equal(editRes.result.content.length, 2);
    assert.equal(editRes.result.content[0].type, "text");
    assert.match(editRes.result.content[0].text, new RegExp(editOut.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(editRes.result.content[0].text, /show_image/);
    assert.equal(editRes.result.content[1].type, "image");
    assert.equal(editRes.result.content[1].mimeType, "image/png");
    assert.equal(editRes.result.content[1].data, OUTPUT_PNG_B64);

    const savedEdit = await fs.readFile(editOut);
    assert.deepEqual(savedEdit, OUTPUT_PNG_BUF);

    const editReq = recordedRequests[0];
    assert.equal(editReq.headers["x-goog-api-key"], "test-gemini-key");
    const editBody = JSON.parse(editReq.body.toString("utf8"));
    assert.deepEqual(editBody.generationConfig.responseModalities, ["IMAGE", "TEXT"]);
    assert.equal(editBody.contents[0].parts[1].inlineData.mimeType, "image/png");
    assert.equal(editBody.contents[0].parts[1].inlineData.data, INPUT_PNG_B64);

    const genOut = path.join(workDir, "gemini-generated.png");
    const genRes = await client.request("tools/call", {
      name: "generate_image",
      arguments: {
        prompt: "A cozy lakeside train station at sunset",
        output_path: genOut
      }
    });

    assert.notEqual(genRes.result.isError, true);
    assert.equal(genRes.result.content.length, 2);
    assert.equal(genRes.result.content[0].type, "text");
    assert.match(genRes.result.content[0].text, /show_image/);
    assert.equal(genRes.result.content[1].type, "image");
    assert.equal(genRes.result.content[1].mimeType, "image/png");
    assert.equal(genRes.result.content[1].data, OUTPUT_PNG_B64);

    const savedGen = await fs.readFile(genOut);
    assert.deepEqual(savedGen, OUTPUT_PNG_BUF);
  } finally {
    await client.close();
  }
});

test("OpenAI edit_image and generate_image save PNG and return text + image block", async () => {
  recordedRequests = [];
  const client = startMcpClient({
    OPENAI_API_KEY: "test-openai-key",
    OPENAI_API_BASE: mockBaseUrl
  });

  try {
    await client.request("initialize", { protocolVersion: "2024-11-05" });

    const editOut = path.join(workDir, "openai-edited.png");
    const editRes = await client.request("tools/call", {
      name: "edit_image",
      arguments: {
        image_path: inputImagePath,
        prompt: "Convert this photo into Studio Ghibli watercolor anime art",
        output_path: editOut
      }
    });

    assert.notEqual(editRes.result.isError, true);
    assert.equal(editRes.result.content.length, 2);
    assert.equal(editRes.result.content[0].type, "text");
    assert.match(editRes.result.content[0].text, /show_image/);
    assert.equal(editRes.result.content[1].type, "image");
    assert.equal(editRes.result.content[1].mimeType, "image/png");
    assert.equal(editRes.result.content[1].data, OUTPUT_PNG_B64);

    const savedEdit = await fs.readFile(editOut);
    assert.deepEqual(savedEdit, OUTPUT_PNG_BUF);

    const editReq = recordedRequests[0];
    assert.equal(editReq.headers["authorization"], "Bearer test-openai-key");
    assert.match(editReq.headers["content-type"], /^multipart\/form-data;/);
    const multipartText = editReq.body.toString("latin1");
    assert.match(multipartText, /name="model"\r\n\r\ngpt-image-1-mini/);
    assert.match(multipartText, /name="prompt"\r\n\r\nConvert this photo into Studio Ghibli/);
    assert.match(multipartText, /filename="photo\.png"/);

    const genOut = path.join(workDir, "openai-generated.png");
    const genRes = await client.request("tools/call", {
      name: "generate_image",
      arguments: {
        prompt: "A misty mountain valley in watercolor",
        size: "1024x1024",
        output_path: genOut
      }
    });

    assert.notEqual(genRes.result.isError, true);
    assert.equal(genRes.result.content.length, 2);
    assert.equal(genRes.result.content[0].type, "text");
    assert.match(genRes.result.content[0].text, /show_image/);
    assert.equal(genRes.result.content[1].type, "image");
    assert.equal(genRes.result.content[1].mimeType, "image/png");
    assert.equal(genRes.result.content[1].data, OUTPUT_PNG_B64);

    const savedGen = await fs.readFile(genOut);
    assert.deepEqual(savedGen, OUTPUT_PNG_BUF);

    const genReq = recordedRequests[1];
    assert.equal(genReq.headers["authorization"], "Bearer test-openai-key");
    const genBody = JSON.parse(genReq.body.toString("utf8"));
    assert.deepEqual(genBody, {
      model: "gpt-image-1-mini",
      prompt: "A misty mountain valley in watercolor",
      size: "1024x1024"
    });
  } finally {
    await client.close();
  }
});
