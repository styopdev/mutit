import assert from "node:assert/strict";
import { test } from "node:test";
import { createGenerationPlan, generateRowsBatch } from "../src/generator.ts";

async function createEmptyTargetPlan(provider, modelRows) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ rows: modelRows }) } }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
  try {
    return await createGenerationPlan(
      {
        table: { name: provider === "redis" ? "users:" : "users" },
        columns: [],
        indexes: [],
        samples: [],
      },
      21,
      "Generate users with a name and age",
      "test-token",
      "test-model",
      provider,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("empty MongoDB target infers fields and leaves _id to MongoDB", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    name: `User ${index + 1}`,
    age: 20 + index,
  }));
  const { plan, previewRows } = await createEmptyTargetPlan("mongodb", rows);

  assert.equal(plan.schemaInferred, true);
  assert.deepEqual(
    plan.analysis.columns.map((column) => column.name),
    ["age", "name", "_id"],
  );
  assert.equal(plan.analysis.columns.at(-1).generated, true);
  assert.equal(plan.analysis.samples.length, 0);
  assert.equal(Object.hasOwn(previewRows[0], "_id"), false);
  assert.deepEqual(Object.keys(generateRowsBatch(plan, 20, 1)[0]), ["age", "name"]);
});

test("empty Redis prefix infers fields for hash generation", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    name: `User ${index + 1}`,
    age: 20 + index,
  }));
  const { plan, previewRows } = await createEmptyTargetPlan("redis", rows);

  assert.equal(plan.schemaInferred, true);
  assert.deepEqual(plan.analysis.columns.map((column) => column.name), ["age", "name"]);
  assert.equal(plan.analysis.samples.length, 0);
  assert.deepEqual(Object.keys(previewRows[0]).sort(), ["age", "name"]);
  assert.deepEqual(Object.keys(generateRowsBatch(plan, 20, 1)[0]).sort(), ["age", "name"]);
});
