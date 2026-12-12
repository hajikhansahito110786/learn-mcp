// The embedder (src/embed.ts) and the vector checks (src/vectors.ts). Needs no database and no
// network: the real AI binding is replaced by a fake that returns whatever the test needs.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { currentModel, embed, embedderMode } from "../src/embed";
import {
  EMBEDDING_DIMENSIONS, EMBEDDING_MODEL, EmbeddingError, TEST_EMBEDDING_MODEL,
  checkVectors, cosineSimilarity, testEmbed, toPgVector,
} from "../src/vectors";

type Call = { model: string; input: { text: string[]; truncate_inputs?: boolean } };

// The test env with EMBEDDER and AI replaced. Every other binding is read through the prototype.
function envWith(embedder: unknown, respond?: (texts: string[]) => unknown): { env: Env; calls: Call[] } {
  const calls: Call[] = [];
  const ai = {
    run: async (model: string, input: Call["input"]) => {
      calls.push({ model, input });
      if (!respond) throw new Error("the AI binding must not be called in this test");
      return respond(input.text);
    },
  };
  return {
    env: Object.create(env, { EMBEDDER: { value: embedder }, AI: { value: ai } }) as Env,
    calls,
  };
}

const vectorOf = (n: number, fill = 0.01) => new Array<number>(n).fill(fill);

describe("choosing the embedder", () => {
  it("the test runtime uses the test embedder (vitest.config.ts sets EMBEDDER=test)", () => {
    expect(embedderMode(env)).toBe("test");
    expect(currentModel(env)).toBe(TEST_EMBEDDING_MODEL);
  });

  it("not set, empty or workers-ai means bge-m3", () => {
    for (const value of [undefined, "", "workers-ai"]) {
      expect(embedderMode(envWith(value).env)).toBe("workers-ai");
      expect(currentModel(envWith(value).env)).toBe(EMBEDDING_MODEL);
    }
  });

  it("refuses any other embedder instead of guessing", () => {
    for (const value of ["Test", "openai", "bge-m3", 1, true]) {
      expect(() => embedderMode(envWith(value).env)).toThrow(EmbeddingError);
    }
  });
});

describe("embed() with bge-m3 (a fake AI binding)", () => {
  it("asks bge-m3 for every text, without truncation, and returns its 1,024-number vectors", async () => {
    const { env: e, calls } = envWith("workers-ai", (texts) => ({ shape: [texts.length, 1024], data: texts.map(() => vectorOf(1024)) }));
    const r = await embed(e, ["returns within 14 days", "credit terms"]);
    expect(r.model).toBe(EMBEDDING_MODEL);
    expect(r.vectors).toHaveLength(2);
    expect(r.vectors.every((v) => v.length === EMBEDDING_DIMENSIONS)).toBe(true);
    expect(calls).toEqual([{ model: "@cf/baai/bge-m3", input: { text: ["returns within 14 days", "credit terms"], truncate_inputs: false } }]);
  });

  it("sends at most 50 texts per call and keeps the order", async () => {
    const { env: e, calls } = envWith("workers-ai", (texts) => ({ data: texts.map((t) => vectorOf(1024, Number(t) + 1)) }));
    const texts = Array.from({ length: 120 }, (_, i) => String(i));
    const r = await embed(e, texts);
    expect(calls.map((c) => c.input.text.length)).toEqual([50, 50, 20]);
    expect(r.vectors.map((v) => v[0] - 1)).toEqual(texts.map(Number));
  });

  it("fails loudly on 768 numbers (a different model's size)", async () => {
    const { env: e } = envWith("workers-ai", (texts) => ({ data: texts.map(() => vectorOf(768)) }));
    await expect(embed(e, ["a rule"])).rejects.toThrow(/768 numbers, expected 1024/);
  });

  it("fails loudly when a vector is missing, or the response has none", async () => {
    await expect(embed(envWith("workers-ai", () => ({ data: [vectorOf(1024)] })).env, ["a", "b"])).rejects.toThrow(
      /expected 2 vectors, got 1/,
    );
    await expect(embed(envWith("workers-ai", () => ({ request_id: "queued" })).env, ["a"])).rejects.toThrow(EmbeddingError);
  });

  it("fails loudly on NaN or a non-number", async () => {
    const withNaN = vectorOf(1024);
    withNaN[7] = Number.NaN;
    await expect(embed(envWith("workers-ai", () => ({ data: [withNaN] })).env, ["a"])).rejects.toThrow(/finite/);
    const withText = vectorOf(1024) as unknown[];
    withText[3] = "0.1";
    await expect(embed(envWith("workers-ai", () => ({ data: [withText] })).env, ["a"])).rejects.toThrow(/finite/);
  });

  it("refuses to embed an empty text, without calling the model", async () => {
    const { env: e, calls } = envWith("workers-ai", () => ({ data: [] }));
    await expect(embed(e, ["ok", "   "])).rejects.toThrow(/empty text/);
    expect(calls).toEqual([]);
  });
});

describe("embed() with the test embedder", () => {
  it("never calls the AI binding", async () => {
    const { env: e, calls } = envWith("test"); // the fake AI throws if called
    const r = await embed(e, ["MATRIX-A discount rule"]);
    expect(r.model).toBe(TEST_EMBEDDING_MODEL);
    expect(r.vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(calls).toEqual([]);
  });
});

describe("the deterministic test embedder", () => {
  it("returns the same 1,024 numbers, of length 1, every time", () => {
    const a = testEmbed("New customers may get at most 10 percent off.");
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(testEmbed("New customers may get at most 10 percent off."));
    expect(Math.hypot(...a)).toBeCloseTo(1, 10);
  });

  it("puts texts that share words closer than texts that don't", () => {
    const rule = testEmbed("Opened items can be returned within 7 days with a receipt.");
    const close = testEmbed("Can opened items be returned?");
    const far = testEmbed("What is the weather in Lahore tomorrow?");
    expect(cosineSimilarity(rule, close)).toBeGreaterThan(cosineSimilarity(rule, far));
    expect(cosineSimilarity(rule, rule)).toBeCloseTo(1, 10);
  });

  it("gives a text with no content words a valid vector that matches almost nothing", () => {
    const empty = testEmbed("is it?");
    expect(Math.hypot(...empty)).toBeCloseTo(1, 10);
    expect(cosineSimilarity(empty, testEmbed("Opened items can be returned within 7 days."))).toBeLessThan(0.3);
  });
});

describe("vector helpers", () => {
  it("checkVectors returns the vectors when all is well", () => {
    expect(checkVectors([vectorOf(1024)], 1)).toHaveLength(1);
  });

  it("toPgVector writes pgvector's text form", () => {
    expect(toPgVector([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });

  it("cosineSimilarity refuses vectors of different lengths", () => {
    expect(() => cosineSimilarity([1, 0], [1, 0, 0])).toThrow(EmbeddingError);
  });
});
