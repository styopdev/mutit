import assert from "node:assert/strict";
import { test } from "node:test";
import { createGenerationPlan, generateRowsBatch } from "../src/generator.ts";
import {
  buildRedisCommands,
  extendMongoValidatorForMutit,
  findDependentMongoView,
  parseMysqlEnumValues,
  removeMutitFromMongoValidator,
} from "../src/database.ts";

const testLlmConfig = {
  apiKey: "test-token",
  model: "test-model",
};

async function createPlan(analysis, provider, modelRows, count = 21, redisType) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              ...(redisType ? { redisType } : {}),
              rows: modelRows,
            }),
          }],
        },
      }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
  try {
    return await createGenerationPlan(
      analysis,
      count,
      "Generate users with a name and age",
      testLlmConfig,
      provider,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("generation uses the Gemini generateContent API and JSON response mode", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl;
  let requestOptions;
  globalThis.fetch = async (url, options) => {
    requestUrl = url;
    requestOptions = options;
    return new Response(
      JSON.stringify({
        candidates: [{
          content: {
            parts: [
              { text: "internal reasoning", thought: true },
              { text: JSON.stringify({ rows: Array.from({ length: 20 }, () => ({ name: "Ada" })) }) },
            ],
          },
        }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };
  try {
    await createGenerationPlan(
      {
        table: { name: "users" },
        columns: [{ name: "name", dataType: "string", nullable: false, generated: false, primary: false }],
        indexes: [],
        samples: [],
      },
      20,
      "Generate users",
      testLlmConfig,
      "postgres",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(
    requestUrl,
    "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent",
  );
  assert.equal(requestOptions.headers["x-goog-api-key"], "test-token");
  const requestBody = JSON.parse(requestOptions.body);
  assert.equal(requestBody.generationConfig.maxOutputTokens, 4096);
  assert.equal(requestBody.generationConfig.responseMimeType, "application/json");
  assert.equal(requestBody.generationConfig.temperature, 0.7);
  assert.match(requestBody.systemInstruction.parts[0].text, /synthetic database records/);
  assert.equal(requestBody.contents[0].role, "user");
  assert.deepEqual(JSON.parse(requestBody.contents[0].parts[0].text).request, "Generate users");
});

async function createEmptyTargetPlan(provider, modelRows, redisType) {
  return createPlan(
    {
      table: { name: provider === "redis" ? "users:" : "users" },
      columns: [],
      indexes: [],
      samples: [],
    },
    provider,
    modelRows,
    21,
    redisType,
  );
}

test("empty MongoDB target infers fields and leaves _id to MongoDB", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    name: `User ${index + 1}`,
    age: 20 + index,
    brand: index % 2 ? "Nexa Electronics" : "Asterion Motors",
  }));
  const { plan, previewRows } = await createEmptyTargetPlan("mongodb", rows);

  assert.equal(plan.schemaInferred, true);
  assert.deepEqual(
    plan.analysis.columns.map((column) => column.name),
    ["age", "brand", "name", "_id"],
  );
  assert.equal(plan.analysis.columns.at(-1).generated, true);
  assert.equal(plan.analysis.samples.length, 0);
  assert.equal(Object.hasOwn(previewRows[0], "_id"), false);
  const generated = generateRowsBatch(plan, 20, 1)[0];
  assert.deepEqual(Object.keys(generated), ["age", "brand", "name"]);
  assert.ok(["Nexa Electronics", "Asterion Motors"].includes(generated.brand));
  assert.notEqual(generated.name, "John Smith");
});

test("empty Redis prefix infers fields for hash generation", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    name: `User ${index + 1}`,
    age: 20 + index,
    brand: index % 2 ? "Nexa Electronics" : "Asterion Motors",
  }));
  const { plan, previewRows } = await createEmptyTargetPlan("redis", rows, "hash");

  assert.equal(plan.schemaInferred, true);
  assert.deepEqual(plan.analysis.columns.map((column) => column.name), ["age", "brand", "name"]);
  assert.equal(plan.analysis.samples.length, 0);
  assert.deepEqual(Object.keys(previewRows[0]).sort(), ["age", "brand", "name"]);
  const generated = generateRowsBatch(plan, 20, 1)[0];
  assert.deepEqual(Object.keys(generated).sort(), ["age", "brand", "name"]);
  assert.ok(["Nexa Electronics", "Asterion Motors"].includes(generated.brand));
  assert.notEqual(generated.name, "John Smith");
});

test("empty Redis prefix accepts the key type selected by the prompt", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    values: [`item-${index + 1}`, `item-${index + 2}`],
  }));
  const { plan, previewRows } = await createEmptyTargetPlan("redis", rows, "list");

  assert.equal(plan.analysis.redisType, "list");
  assert.deepEqual(plan.analysis.columns.map((column) => column.name), ["values"]);
  assert.ok(Array.isArray(previewRows[0].values));
  assert.ok(Array.isArray(generateRowsBatch(plan, 20, 1)[0].values));
});

test("local expansion advances numeric IDs and uses AI seed values for Redis strings", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    id: index + 1,
    age: String(30 + index),
    email: `seed${index}@model.test`,
    username: `model_user${index}`,
    brand: index % 2 ? "Nexa Electronics" : "Asterion Motors",
  }));
  const { plan } = await createPlan(
    {
      table: { name: "users:" },
      redisType: "hash",
      columns: [
        { name: "id", dataType: "integer", nullable: false, generated: false, primary: true },
        { name: "age", dataType: "integer", nullable: false, generated: false, primary: false },
        { name: "email", dataType: "string", nullable: false, generated: false, primary: false },
        { name: "username", dataType: "string", nullable: false, generated: false, primary: false },
        { name: "brand", dataType: "string", nullable: false, generated: false, primary: false },
      ],
      indexes: [],
      samples: [{ id: "5000", age: "47", email: "existing@example.test", username: "existing_user", brand: "Existing Brand" }],
    },
    "redis",
    rows,
  );

  const generatedSeeds = generateRowsBatch(plan, 0, 20);
  assert.deepEqual(generatedSeeds.map((row) => row.id), Array.from({ length: 20 }, (_, i) => 5001 + i));
  assert.equal(new Set(generatedSeeds.map((row) => row.email)).size, 20);
  assert.equal(new Set(generatedSeeds.map((row) => row.username)).size, 20);

  const generated = generateRowsBatch(plan, 20, 1)[0];
  assert.equal(generated.id, 5021);
  assert.equal(generated.age, 51);
  assert.equal(generated.email, "seed0.21@model.test");
  assert.equal(generated.username, "model_user21");
  assert.equal(generated.brand, "Asterion Motors");
});

test("required email columns reject unusable AI seed values", async () => {
  const rows = Array.from({ length: 20 }, () => ({ email: "not-an-email" }));
  await assert.rejects(
    createPlan(
      {
        table: { name: "users" },
        columns: [
          { name: "email", dataType: "string", nullable: false, generated: false, primary: false },
        ],
        indexes: [],
        samples: [],
      },
      "postgres",
      rows,
    ),
    /No valid AI-generated email seed/,
  );
});

test("enum columns only generate allowed values, including model seed rows", async () => {
  const rows = Array.from({ length: 20 }, (_, index) => ({
    status: index % 2 ? "invalid" : "active",
  }));
  const { plan } = await createPlan(
    {
      table: { name: "orders" },
      columns: [
        {
          name: "status",
          dataType: "USER-DEFINED",
          enumValues: ["pending", "active", "complete"],
          nullable: false,
          generated: false,
          primary: false,
        },
      ],
      indexes: [],
      samples: [],
    },
    "postgres",
    rows,
  );

  const generated = generateRowsBatch(plan, 0, 21);
  assert.ok(generated.every((row) => ["pending", "active", "complete"].includes(row.status)));
  assert.ok(generated.every((row) => row.status !== "invalid"));
});

test("MySQL enum metadata parser handles escaped quotes and commas", () => {
  assert.deepEqual(
    parseMysqlEnumValues(String.raw`enum('pending','in progress','it\'s ready','a,b')`),
    ["pending", "in progress", "it's ready", "a,b"],
  );
  assert.equal(parseMysqlEnumValues("varchar(20)"), undefined);
  assert.equal(parseMysqlEnumValues("enum('unfinished') trailing"), undefined);
});

test("strict MongoDB validators allow the Mutit marker without changing other rules", () => {
  const validator = {
    $jsonSchema: {
      bsonType: "object",
      required: ["name"],
      properties: { name: { bsonType: "string" } },
      additionalProperties: false,
    },
  };
  const extension = extendMongoValidatorForMutit(validator);

  assert.equal(extension.changed, true);
  assert.deepEqual(extension.validator, {
    $jsonSchema: {
      bsonType: "object",
      required: ["name"],
      properties: {
        name: { bsonType: "string" },
        isMutit: { bsonType: "bool" },
      },
      additionalProperties: false,
    },
  });
  assert.deepEqual(validator.$jsonSchema.properties, { name: { bsonType: "string" } });
  assert.equal(extendMongoValidatorForMutit({ $jsonSchema: { bsonType: "object" } }).changed, false);

  const composed = extendMongoValidatorForMutit({
    $jsonSchema: {
      allOf: [{
        properties: { name: { bsonType: "string" } },
        additionalProperties: false,
      }],
    },
  });
  assert.equal(composed.changed, true);
  assert.deepEqual(composed.validator, {
    $jsonSchema: {
      allOf: [{
        properties: {
          name: { bsonType: "string" },
          isMutit: { bsonType: "bool" },
        },
        additionalProperties: false,
      }],
    },
  });
});

test("MongoDB rollback removes the Mutit field from strict validator rules", () => {
  const extension = removeMutitFromMongoValidator({
    $and: [{
      $jsonSchema: {
        allOf: [{
          required: ["name", "isMutit"],
          properties: {
            name: { bsonType: "string" },
            isMutit: { bsonType: "bool" },
          },
          additionalProperties: false,
        }],
      },
    }],
  });

  assert.equal(extension.changed, true);
  assert.deepEqual(extension.validator, {
    $and: [{
      $jsonSchema: {
        allOf: [{
          required: ["name"],
          properties: { name: { bsonType: "string" } },
          additionalProperties: false,
        }],
      },
    }],
  });
});

test("MongoDB view dependency checks include view-on, lookup, and transitive sources", () => {
  const views = [
    { name: "nested_view", options: { viewOn: "user_view" } },
    { name: "user_view", options: { viewOn: "users" } },
    { name: "joined_view", options: { viewOn: "orders", pipeline: [{ $lookup: { from: "users" } }] } },
    { name: "unrelated_view", options: { viewOn: "products" } },
  ];

  assert.equal(findDependentMongoView(views, "users"), "nested_view");
  assert.equal(findDependentMongoView(views, "orders"), "joined_view");
  assert.equal(findDependentMongoView(views, "products"), "unrelated_view");
  assert.equal(findDependentMongoView(views, "missing"), undefined);
});

test("Redis key types map to valid native write commands", () => {
  assert.deepEqual(buildRedisCommands("p:1", { value: "text" }, "string"), [
    ["SET", "p:1", "text"],
  ]);
  assert.deepEqual(buildRedisCommands("p:2", { name: "Ada", age: 30 }, "hash"), [
    ["HSET", "p:2", "name", "Ada", "age", "30"],
  ]);
  assert.deepEqual(buildRedisCommands("p:3", { values: ["a", 2] }, "list"), [
    ["RPUSH", "p:3", "a", "2"],
  ]);
  assert.deepEqual(buildRedisCommands("p:4", { values: ["a", "b"] }, "set"), [
    ["SADD", "p:4", "a", "b"],
  ]);
  assert.deepEqual(buildRedisCommands("p:5", {
    entries: [{ member: "a", score: 1.5 }],
  }, "zset"), [["ZADD", "p:5", "1.5", "a"]]);
  assert.deepEqual(buildRedisCommands("p:6", {
    entries: [{ action: "opened" }, { action: "closed" }],
  }, "stream"), [
    ["XADD", "p:6", "*", "action", "opened"],
    ["XADD", "p:6", "*", "action", "closed"],
  ]);
  assert.throws(() => buildRedisCommands("p:7", { values: [] }, "list"), /non-empty/);
});
