#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import readline from "node:readline";
import crypto from "node:crypto";

const SERVER_NAME = "vicuna-mcp-image-edit";
const SERVER_VERSION = "0.1.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-image";
const DEFAULT_OPENAI_MODEL = "gpt-image-1-mini";

const MISSING_KEY_MESSAGE =
  "No image API key is configured. Add a Gemini API key (free tier available at https://aistudio.google.com/apikey) or an OpenAI API key in Vicuna Settings -> Plugins -> Image Edit -> Configure.";

const TOOLS = [
  {
    name: "edit_image",
    description:
      "Edit or restyle an existing image on disk (for example, converting a photo into Studio Ghibli watercolor anime art) using Google Gemini (gemini-2.5-flash-image) or OpenAI (gpt-image-1-mini). Saves the result to disk and returns both the saved path and an inline image.",
    inputSchema: {
      type: "object",
      properties: {
        image_path: {
          type: "string",
          description: "Path to the source image file (PNG, JPEG, WebP, or GIF)."
        },
        prompt: {
          type: "string",
          description:
            "Editing instruction describing how to transform the image (e.g. 'Convert this photo into Studio Ghibli watercolor anime art')."
        },
        provider: {
          type: "string",
          enum: ["auto", "gemini", "openai"],
          default: "auto",
          description:
            "Image provider to use. 'auto' prefers Gemini when GEMINI_API_KEY is set, otherwise OpenAI when OPENAI_API_KEY is set."
        },
        output_path: {
          type: "string",
          description:
            "Optional file path where the edited image should be saved. Defaults to ~/vicuna/cache/image-edit/ with a timestamped filename."
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults: 'gemini-2.5-flash-image' for Gemini, 'gpt-image-1-mini' for OpenAI)."
        }
      },
      required: ["image_path", "prompt"],
      additionalProperties: false
    }
  },
  {
    name: "generate_image",
    description:
      "Generate a new image from a text prompt using Google Gemini (gemini-2.5-flash-image) or OpenAI (gpt-image-1-mini). Saves the result to disk and returns both the saved path and an inline image.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Text prompt describing the image to generate."
        },
        provider: {
          type: "string",
          enum: ["auto", "gemini", "openai"],
          default: "auto",
          description:
            "Image provider to use. 'auto' prefers Gemini when GEMINI_API_KEY is set, otherwise OpenAI when OPENAI_API_KEY is set."
        },
        output_path: {
          type: "string",
          description:
            "Optional file path where the generated image should be saved. Defaults to ~/vicuna/cache/image-edit/ with a timestamped filename."
        },
        model: {
          type: "string",
          description:
            "Optional model override (defaults: 'gemini-2.5-flash-image' for Gemini, 'gpt-image-1-mini' for OpenAI)."
        },
        size: {
          type: "string",
          description:
            "Optional output size for OpenAI (e.g. '1024x1024', '1536x1024', '1024x1536', 'auto')."
        }
      },
      required: ["prompt"],
      additionalProperties: false
    }
  }
];

function expandHome(filePath) {
  if (typeof filePath !== "string") return "";
  if (filePath === "~") return os.homedir();
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

function detectMimeType(buffer, filePath = "") {
  if (buffer && buffer.length >= 12) {
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      return "image/png";
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return "image/webp";
    }
    if (
      buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38
    ) {
      return "image/gif";
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    default:
      return null;
  }
}

function extForMime(mimeType) {
  switch (mimeType) {
    case "image/jpeg":
      return ".jpg";
    case "image/webp":
      return ".webp";
    case "image/gif":
      return ".gif";
    case "image/png":
    default:
      return ".png";
  }
}

function formatTimestamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

function sanitizeStem(name) {
  const cleaned = name
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "image";
}

function resolveOutputPath(outputPath, prefix, mimeType) {
  if (outputPath && typeof outputPath === "string" && outputPath.trim()) {
    return path.resolve(expandHome(outputPath.trim()));
  }
  const cacheDir = path.join(os.homedir(), "vicuna", "cache", "image-edit");
  const suffix = crypto.randomBytes(2).toString("hex");
  const filename = `${sanitizeStem(prefix)}-${formatTimestamp()}-${suffix}${extForMime(mimeType)}`;
  return path.join(cacheDir, filename);
}

function resolveProvider(requested = "auto") {
  const provider = requested || "auto";
  const geminiKey = (process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = (process.env.OPENAI_API_KEY || "").trim();

  if (provider === "auto") {
    if (geminiKey) return { provider: "gemini", apiKey: geminiKey };
    if (openaiKey) return { provider: "openai", apiKey: openaiKey };
    throw new Error(MISSING_KEY_MESSAGE);
  }

  if (provider === "gemini") {
    if (!geminiKey) {
      throw new Error(
        "GEMINI_API_KEY is not set. Add your Gemini API key in Vicuna Settings -> Plugins -> Image Edit -> Configure."
      );
    }
    return { provider: "gemini", apiKey: geminiKey };
  }

  if (provider === "openai") {
    if (!openaiKey) {
      throw new Error(
        "OPENAI_API_KEY is not set. Add your OpenAI API key in Vicuna Settings -> Plugins -> Image Edit -> Configure."
      );
    }
    return { provider: "openai", apiKey: openaiKey };
  }

  throw new Error(
    `Unsupported provider "${provider}". Expected "auto", "gemini", or "openai".`
  );
}

function geminiBaseUrl() {
  return (
    process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com"
  ).replace(/\/+$/, "");
}

function openaiBaseUrl() {
  return (process.env.OPENAI_API_BASE || "https://api.openai.com").replace(
    /\/+$/,
    ""
  );
}

async function parseErrorResponse(res) {
  const raw = await res.text();
  try {
    const parsed = JSON.parse(raw);
    const msg =
      parsed?.error?.message ||
      parsed?.message ||
      (typeof parsed?.error === "string" ? parsed.error : null);
    if (msg) return `${res.status} ${res.statusText}: ${msg}`;
  } catch {
    // Fall through to raw text
  }
  const snippet = raw.trim().slice(0, 400);
  return `${res.status} ${res.statusText}${snippet ? `: ${snippet}` : ""}`;
}

async function callGemini({ apiKey, model, parts }) {
  const url = `${geminiBaseUrl()}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey
    },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ["IMAGE", "TEXT"]
      }
    })
  });

  if (!res.ok) {
    throw new Error(`Gemini API error (${await parseErrorResponse(res)})`);
  }

  const json = await res.json();
  const candidates = Array.isArray(json?.candidates) ? json.candidates : [];
  const responseParts = candidates[0]?.content?.parts || [];

  let imageData = null;
  let imageMime = "image/png";
  const textNotes = [];

  for (const part of responseParts) {
    const inline = part?.inlineData || part?.inline_data;
    if (!imageData && inline?.data) {
      imageData = inline.data;
      imageMime = inline.mimeType || inline.mime_type || "image/png";
    }
    if (typeof part?.text === "string" && part.text.trim()) {
      textNotes.push(part.text.trim());
    }
  }

  if (!imageData) {
    const reason =
      candidates[0]?.finishReason || json?.promptFeedback?.blockReason || "";
    const detail = [reason && `reason: ${reason}`, textNotes.join(" ")]
      .filter(Boolean)
      .join(" — ");
    throw new Error(
      `Gemini did not return an image${detail ? ` (${detail})` : ""}.`
    );
  }

  const buffer = Buffer.from(imageData, "base64");
  const detectedMime = detectMimeType(buffer) || imageMime;
  return {
    buffer,
    base64: buffer.toString("base64"),
    mimeType: detectedMime,
    note: textNotes.join("\n")
  };
}

async function extractOpenAIImage(json) {
  const item = Array.isArray(json?.data) ? json.data[0] : null;
  if (!item) {
    throw new Error("OpenAI did not return an image in data[0].");
  }

  let buffer;
  if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
    buffer = Buffer.from(item.b64_json, "base64");
  } else if (typeof item.url === "string" && item.url.length > 0) {
    const imgRes = await fetch(item.url);
    if (!imgRes.ok) {
      throw new Error(
        `Failed to download OpenAI image URL (${imgRes.status} ${imgRes.statusText}).`
      );
    }
    buffer = Buffer.from(await imgRes.arrayBuffer());
  } else {
    throw new Error("OpenAI response contained neither b64_json nor url.");
  }

  const format = typeof json?.output_format === "string" ? json.output_format : "";
  const formatMime =
    format === "jpeg" || format === "jpg"
      ? "image/jpeg"
      : format === "webp"
        ? "image/webp"
        : "image/png";
  const mimeType = detectMimeType(buffer) || formatMime;

  return {
    buffer,
    base64: buffer.toString("base64"),
    mimeType,
    note: typeof item.revised_prompt === "string" ? item.revised_prompt : ""
  };
}

async function callOpenAIEdit({ apiKey, model, prompt, inputBuffer, inputMime, filename }) {
  const url = `${openaiBaseUrl()}/v1/images/edits`;
  const form = new FormData();
  form.append("model", model);
  form.append("prompt", prompt);
  form.append("image", new Blob([inputBuffer], { type: inputMime }), filename);

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`
    },
    body: form
  });

  if (!res.ok) {
    throw new Error(`OpenAI API error (${await parseErrorResponse(res)})`);
  }

  return extractOpenAIImage(await res.json());
}

async function callOpenAIGenerate({ apiKey, model, prompt, size }) {
  const url = `${openaiBaseUrl()}/v1/images/generations`;
  const payload = { model, prompt };
  if (typeof size === "string" && size.trim()) {
    payload.size = size.trim();
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    throw new Error(`OpenAI API error (${await parseErrorResponse(res)})`);
  }

  return extractOpenAIImage(await res.json());
}

async function saveImage(outputPath, buffer) {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, buffer);
}

function buildSuccessResult({ action, savedPath, provider, model, mimeType, base64, note }) {
  const lines = [
    `Saved ${action} image to: ${savedPath}`,
    `Provider: ${provider} (${model})`,
    `MIME type: ${mimeType}`
  ];
  if (note) {
    lines.push(`Model note: ${note}`);
  }
  lines.push(
    "",
    `Next step: call vicuna-mcp show_image with path "${savedPath}" so the user sees the image in chat, Telegram, Slack, or Discord.`
  );

  return {
    content: [
      { type: "text", text: lines.join("\n") },
      { type: "image", data: base64, mimeType }
    ]
  };
}

async function handleEditImage(args) {
  const imagePath = typeof args?.image_path === "string" ? args.image_path.trim() : "";
  const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";

  if (!imagePath) {
    throw new Error("Missing required argument: image_path");
  }
  if (!prompt) {
    throw new Error("Missing required argument: prompt");
  }

  const { provider, apiKey } = resolveProvider(args?.provider);
  const resolvedInput = path.resolve(expandHome(imagePath));

  let inputBuffer;
  try {
    inputBuffer = await fs.readFile(resolvedInput);
  } catch (err) {
    throw new Error(`Could not read input image "${resolvedInput}": ${err.message}`);
  }

  const inputMime = detectMimeType(inputBuffer, resolvedInput);
  if (!inputMime) {
    throw new Error(
      `Unsupported image format for "${resolvedInput}". Supported formats: PNG, JPEG, WebP, GIF.`
    );
  }

  const model =
    (typeof args?.model === "string" && args.model.trim()) ||
    (provider === "gemini" ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENAI_MODEL);

  const result =
    provider === "gemini"
      ? await callGemini({
          apiKey,
          model,
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: inputMime,
                data: inputBuffer.toString("base64")
              }
            }
          ]
        })
      : await callOpenAIEdit({
          apiKey,
          model,
          prompt,
          inputBuffer,
          inputMime,
          filename: path.basename(resolvedInput)
        });

  const stem = path.basename(resolvedInput, path.extname(resolvedInput));
  const savedPath = resolveOutputPath(
    args?.output_path,
    `${stem}-edit`,
    result.mimeType
  );
  await saveImage(savedPath, result.buffer);

  return buildSuccessResult({
    action: "edited",
    savedPath,
    provider,
    model,
    mimeType: result.mimeType,
    base64: result.base64,
    note: result.note
  });
}

async function handleGenerateImage(args) {
  const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt) {
    throw new Error("Missing required argument: prompt");
  }

  const { provider, apiKey } = resolveProvider(args?.provider);
  const model =
    (typeof args?.model === "string" && args.model.trim()) ||
    (provider === "gemini" ? DEFAULT_GEMINI_MODEL : DEFAULT_OPENAI_MODEL);

  const result =
    provider === "gemini"
      ? await callGemini({
          apiKey,
          model,
          parts: [{ text: prompt }]
        })
      : await callOpenAIGenerate({
          apiKey,
          model,
          prompt,
          size: args?.size
        });

  const savedPath = resolveOutputPath(
    args?.output_path,
    "generated",
    result.mimeType
  );
  await saveImage(savedPath, result.buffer);

  return buildSuccessResult({
    action: "generated",
    savedPath,
    provider,
    model,
    mimeType: result.mimeType,
    base64: result.base64,
    note: result.note
  });
}

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
  const method = req?.method;

  if (method === "notifications/initialized" || (!hasId && typeof method === "string" && method.startsWith("notifications/"))) {
    return;
  }

  if (!hasId) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const requestedVersion =
          typeof req?.params?.protocolVersion === "string"
            ? req.params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: {}
            },
            serverInfo: {
              name: SERVER_NAME,
              version: SERVER_VERSION
            }
          }
        });
        return;
      }

      case "ping": {
        sendMessage({ jsonrpc: "2.0", id: req.id, result: {} });
        return;
      }

      case "tools/list": {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          result: { tools: TOOLS }
        });
        return;
      }

      case "tools/call": {
        const name = req?.params?.name;
        const args = req?.params?.arguments || {};
        try {
          let result;
          if (name === "edit_image") {
            result = await handleEditImage(args);
          } else if (name === "generate_image") {
            result = await handleGenerateImage(args);
          } else {
            sendMessage({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                isError: true,
                content: [{ type: "text", text: `Unknown tool: ${name}` }]
              }
            });
            return;
          }
          sendMessage({ jsonrpc: "2.0", id: req.id, result });
        } catch (err) {
          sendMessage({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: err instanceof Error ? err.message : String(err)
                }
              ]
            }
          });
        }
        return;
      }

      default: {
        sendMessage({
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`
          }
        });
      }
    }
  } catch (err) {
    sendMessage({
      jsonrpc: "2.0",
      id: req.id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err)
      }
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendMessage({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" }
    });
    return;
  }
  handleRequest(parsed).catch((err) => {
    process.stderr.write(`[${SERVER_NAME}] unhandled error: ${err?.stack || err}\n`);
  });
});
