import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OLLAMA_HOST,
  listOllamaModels,
  OllamaUnreachableError,
  ollamaChat,
  resolveOllamaHost,
  resolveOllamaModel,
} from "../local";

/** Minimal fetch Response stand-in. */
function resp(status: number, body: unknown) {
  return {
    status,
    ok: status >= 200 && status < 300,
    statusText: `status ${status}`,
    json: async () => body,
  };
}

describe("resolveOllamaHost", () => {
  it("defaults to http://localhost:11434", () => {
    const prev = process.env.OLLAMA_HOST;
    delete process.env.OLLAMA_HOST;
    expect(resolveOllamaHost()).toBe(DEFAULT_OLLAMA_HOST);
    if (prev !== undefined) process.env.OLLAMA_HOST = prev;
  });

  it("honors OLLAMA_HOST env override", () => {
    const prev = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = "http://box:9999";
    expect(resolveOllamaHost()).toBe("http://box:9999");
    process.env.OLLAMA_HOST = prev;
  });

  it("an explicit arg wins over the env var", () => {
    const prev = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = "http://envhost:1";
    expect(resolveOllamaHost("http://explicit:2")).toBe("http://explicit:2");
    process.env.OLLAMA_HOST = prev;
  });

  it("strips a trailing slash", () => {
    expect(resolveOllamaHost("http://localhost:11434/")).toBe("http://localhost:11434");
  });
});

describe("listOllamaModels", () => {
  it("GETs /api/tags and returns model names", async () => {
    const fetchImpl = vi.fn(async () => resp(200, { models: [{ name: "llama3.1" }, { name: "mistral" }] }));
    const models = await listOllamaModels("http://localhost:11434", { fetchImpl });
    expect(models).toEqual(["llama3.1", "mistral"]);
    expect(fetchImpl).toHaveBeenCalledWith(
      "http://localhost:11434/api/tags",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it.each([401, 404, 429, 503])("distinguishes HTTP %i from an unreachable model server", async (status) => {
    const cancel = vi.fn(async () => {});
    const json = vi.fn(async () => ({ error: "private" }));
    const fetchImpl = async () => ({ ...resp(status, null), body: { cancel }, json });
    await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).rejects.toThrow(
      `Ollama request failed (${status})`,
    );
    expect(json).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("throws OllamaUnreachableError when the connection is refused", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(listOllamaModels("http://localhost:11434", { fetchImpl })).rejects.toBeInstanceOf(
      OllamaUnreachableError,
    );
  });

  it("carries an honest 'not reachable — is it running?' message", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("ECONNREFUSED");
    });
    await expect(listOllamaModels("http://localhost:11434", { fetchImpl })).rejects.toThrow(
      "Ollama not reachable — is it running?",
    );
  });
});

describe("ollamaChat", () => {
  it("POSTs /api/chat with stream:false and the question as a user message", async () => {
    let captured: any;
    const fetchImpl = vi.fn(async (url: string, init: any) => {
      captured = { url, method: init.method, body: JSON.parse(init.body) };
      return resp(200, { model: "llama3.1", message: { role: "assistant", content: "42" } });
    });
    const res = await ollamaChat("http://localhost:11434", "llama3.1", "meaning of life?", { fetchImpl });
    expect(captured.url).toBe("http://localhost:11434/api/chat");
    expect(captured.method).toBe("POST");
    expect(captured.body).toEqual({
      model: "llama3.1",
      stream: false,
      messages: [{ role: "user", content: "meaning of life?" }],
    });
    expect(res.content).toBe("42");
  });

  it.each([
    null,
    {},
    { message: null },
    { message: {} },
    ...[null, "", " \n\t", false, 42, ["private"], { private: true }].map((content) => ({ message: { content } })),
    { error: "private", message: { content: "partial" } },
    ...["user", "system", null].map((role) => ({ message: { role, content: "private" } })),
    { done: false, message: { content: "partial" } },
    { done: "false", message: { content: "partial" } },
  ])("rejects incomplete or malformed 2xx bodies (#%#) without echoing them", async (body) => {
    const fetchImpl = vi.fn(async () => resp(200, body));
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "model", "hello", { fetchImpl })).rejects.toThrow(
      /^Invalid response$/,
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("does not expose the body through JSON parser errors", async () => {
    const fetchImpl = vi.fn(async () => ({
      ...resp(200, null),
      json: async () => {
        throw new SyntaxError("private");
      },
    }));
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "model", "hello", { fetchImpl })).rejects.toThrow(
      /^Invalid response$/,
    );
  });

  it("preserves text exactly and ignores malformed model metadata", async () => {
    const content = "  hello ☕\n";
    const fetchImpl = vi.fn(async () =>
      resp(200, { done: true, error: null, model: {}, message: { role: "assistant", content } }),
    );
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "chosen", "hello", { fetchImpl })).resolves.toEqual({
      content,
      model: "chosen",
    });
  });

  it("surfaces OllamaUnreachableError when the daemon is down mid-chat", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    await expect(ollamaChat("http://localhost:11434", "llama3.1", "hi", { fetchImpl })).rejects.toBeInstanceOf(
      OllamaUnreachableError,
    );
  });

  it.each([{ error: {} }, { error: "  " }, { error: ["private"] }, { error: "bad\u001b[2J" }])(
    "uses the HTTP status for malformed chat errors (#%#)",
    async (body) => {
      const fetchImpl = async () => resp(502, body);
      await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "m", "hi", { fetchImpl })).rejects.toThrow(
        "Ollama request failed (502)",
      );
    },
  );

  it("keeps the status when the server closes during failure body parsing", async () => {
    const fetchImpl = async () => ({
      ...resp(503, null),
      json: async () => {
        throw new TypeError("private");
      },
    });
    await expect(ollamaChat(DEFAULT_OLLAMA_HOST, "m", "hi", { fetchImpl })).rejects.toThrow(
      "Ollama request failed (503)",
    );
  });

  it("throws a descriptive error on a non-2xx response", async () => {
    const fetchImpl = vi.fn(async () => resp(404, { error: "model 'ghost' not found" }));
    await expect(ollamaChat("http://localhost:11434", "ghost", "hi", { fetchImpl })).rejects.toThrow(
      "model 'ghost' not found",
    );
  });
});

describe("resolveOllamaModel", () => {
  it("returns the explicit --model choice without calling /api/tags", async () => {
    const fetchImpl = vi.fn();
    const model = await resolveOllamaModel("http://localhost:11434", "mistral", { fetchImpl });
    expect(model).toBe("mistral");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { models: null },
    { models: [null] },
    { models: [{ name: 42 }] },
    { models: [{ name: "  " }] },
    { models: [{ name: "local" }], error: "private" },
  ])("rejects malformed discovery data before choosing a model (%#)", async (body) => {
    const fetchImpl = async () => resp(200, body);
    await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).rejects.toThrow(
      /^Invalid response$/,
    );
  });

  it("does not expose a model list parser excerpt", async () => {
    const fetchImpl = async () => ({
      ...resp(200, null),
      json: async () => {
        throw new SyntaxError("private");
      },
    });
    await expect(resolveOllamaModel(DEFAULT_OLLAMA_HOST, undefined, { fetchImpl })).rejects.toThrow(
      /^Invalid response$/,
    );
  });

  it("falls back to the first installed model when none is specified", async () => {
    const fetchImpl = vi.fn(async () => resp(200, { models: [{ name: "llama3.1" }, { name: "mistral" }] }));
    const model = await resolveOllamaModel("http://localhost:11434", undefined, { fetchImpl });
    expect(model).toBe("llama3.1");
  });

  it("throws honestly (no hardcoded guess) when nothing is installed", async () => {
    const fetchImpl = vi.fn(async () => resp(200, { models: [] }));
    await expect(resolveOllamaModel("http://localhost:11434", undefined, { fetchImpl })).rejects.toThrow(
      "No local Ollama models installed",
    );
  });
});
