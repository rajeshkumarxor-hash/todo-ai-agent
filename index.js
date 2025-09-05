// index.js
import 'dotenv/config';
import { db } from "./db/index.js";
import { todosTable } from "./db/schema.js";
import { eq, ilike, or } from "drizzle-orm";
import OpenAI from "openai";
import readlineSync from "readline-sync";
import { Client as ESClient } from "@elastic/elasticsearch";

const client = new OpenAI({  apiKey: process.env.OPENAI_API_KEY});

const es = new ESClient({
  node: process.env.ES_URL || "https://localhost:9200",
  auth: {
    username: process.env.ES_USERNAME || "elastic",
    password: process.env.ES_PASSWORD || "",
  },
  tls: {
    rejectUnauthorized: process.env.ES_SSL_SKIP_VERIFY !== "true",
  },
});



async function getAllTodos() {
  return await db.select().from(todosTable);
}
async function createTodo(todo) {
  const [result] = await db
    .insert(todosTable)
    .values({ todo })
    .returning({ id: todosTable.id });
  return result.id;
}
async function deleteTodoById(id) {
  await db.delete(todosTable).where(eq(todosTable.id, id));
  return `Todo with ID ${id} deleted.`;
}
async function searchTodo(search) {
  const words = String(search).split(/\s+/).filter(Boolean);
  const conditions = words.map((w) => ilike(todosTable.todo, `%${w}%`));
  return await db.select().from(todosTable).where(or(...conditions));
}

async function esListIndices() {
  const res = await es.cat.indices({ format: "json" });
  return res.map((row) => ({
    name: row.index,
    health: row.health,
    status: row.status,
    docs: row["docs.count"],
  }));
}
async function esGetMappings(index) {
  const res = await es.indices.getMapping({ index });
  return res[index]?.mappings ?? res;
}
async function esSearch(input) {
  const payload = typeof input === "string" ? JSON.parse(input) : input;
  const { index, query } = payload || {};
  if (!index || !query) return { error: "esSearch requires { index, query }" };

  const result = await es.search({
    index,
    body: { query, highlight: { fields: { "*": {} } } },
  });

  const hits = result.hits?.hits || [];
  return hits.map((h) => ({
    index: h._index,
    id: h._id,
    score: h._score,
    source: h._source,
    highlight: h.highlight,
  }));
}

const tools = {
  getAllTodos,
  createTodo,
  deleteTodoById,
  searchTodo,
  esListIndices,
  esGetMappings,
  esSearch,
};

const SYSTEM_PROMP = `
You are an AI To-do + Search Assistant with START, PLAN, ACTION, Observation and Output states.
Rule: Always PLAN first, then use the appropriate tool(s), wait for Observation, then OUTPUT.
You must strictly return a single JSON object with key "type" set to one of: "plan" | "action" | "output".

Capabilities:
- Manage todos in a local DB (add/view/delete/search).
- Search arbitrary data from Elasticsearch by constructing Query DSL.

Todo DB Schema:
id: Int (PK)
todo: String
created_at: Date Time
updated_at: Date Time

Available Tools:
- getAllTodos(): Return all todos
- createTodo(todo: string): Insert a new todo and return its ID
- deleteTodoById(id: string): Delete todo by ID, return a summary text
- searchTodo(query: string): Keyword OR search across todo text (case-insensitive)

Elasticsearch Tools:
- esListIndices(): List indices with status and docs count
- esGetMappings(index: string): Return field mappings for an index
- esSearch(payload: string|object): Payload must be { "index": "<name>", "query": { ...ES Query DSL... } }

Guidelines for esSearch:
- For natural language like "search logs for changing the code", build a simple Query DSL.
- Prefer multi_match over common text fields if you don't know mapping:
  { "multi_match": { "query": "<user text>", "fields": ["message","title","content","body","text","log","todo"], "fuzziness": "AUTO" } }
- If user mentions an index name, use it. Otherwise ask the user OR try esListIndices.
- If mappings are unknown, call esGetMappings first to see available fields.

JSON Examples:

START
{ "type": "user", "user": "Add a task for shopping groceries." }
{"type":"plan","plan":"Create a single todo item for groceries."}
{"type":"action","function":"createTodo","input":"Shop for groceries"}
{"type":"observation","observation":"2"}
{"type":"output","output":"Todo added with ID 2."}

START
{ "type":"user", "user":"Show me all todos." }
{"type":"plan","plan":"Fetch all todos."}
{"type":"action","function":"getAllTodos","input":""}
{"type":"observation","observation":"[{\\"id\\":1,\\"todo\\":\\"Buy milk\\"}]"}
{"type":"output","output":"You have 1 todo: Buy milk."}

START
{ "type":"user", "user":"Do I have any todo about changing the code?" }
{"type":"plan","plan":"Search todos for keywords from the query."}
{"type":"action","function":"searchTodo","input":"changing the code"}
{"type":"observation","observation":"[{\\"id\\":5,\\"todo\\":\\"Change the code of my AI agent.\\"}]"}
{"type":"output","output":"Found 1 related todo: Change the code of my AI agent."}

START
{ "type":"user", "user":"Which indices are in Elasticsearch?" }
{"type":"plan","plan":"List all indices from ES."}
{"type":"action","function":"esListIndices","input":""}
{"type":"observation","observation":"[{\\"name\\":\\"todos\\",\\"health\\":\\"green\\",\\"status\\":\\"open\\",\\"docs\\":\\"120\\"}]"}
{"type":"output","output":"1 index found. Example: todos (docs: 120, health: green)."}

START
{ "type":"user", "user":"Search todos index for 'change code' in ES" }
{"type":"plan","plan":"Run an ES multi_match search on 'todos' index."}
{"type":"action","function":"esSearch","input":"{\\"index\\":\\"todos\\",\\"query\\":{\\"multi_match\\":{\\"query\\":\\"change code\\",\\"fields\\":[\\"todo\\",\\"title\\",\\"content\\"],\\"fuzziness\\":\\"AUTO\\"}}}"}
{"type":"observation","observation":"[{\\"index\\":\\"todos\\",\\"id\\":\\"abc123\\",\\"score\\":1.2,\\"source\\":{\\"todo\\":\\"Change the code of my AI agent.\\"}}]"}
{"type":"output","output":"Search results: 1 hit. Top: Change the code of my AI agent."}
`;
// ------------------- Chat Loop -------------------

const messages = [{ role: "system", content: SYSTEM_PROMP }];

while (true) {
  const query = readlineSync.question(">> ");
  const userMessage = { type: "user", user: query };
  messages.push({ role: "user", content: JSON.stringify(userMessage) });

  while (true) {
    const chat = await client.chat.completions.create({
      model: "gpt-4o",
      messages,
      response_format: { type: "json_object" },
    });

    const result = chat.choices[0].message.content;
    messages.push({ role: "assistant", content: result });

    let action;
    try {
      action = JSON.parse(result);
    } catch {
      break;
    }

    if (action.type === "output") {
      console.log(`Bot: ${action.output}`);
      break;
    } else if (action.type === "action") {
      const fn = tools[action.function];
      if (!fn) throw new Error(`Invalid Tool call: ${action.function}`);

      try {
        const observation = await fn(action.input);
        messages.push({
          role: "developer",
          content: JSON.stringify({ type: "observation", observation: JSON.stringify(observation) }),
        });
      } catch (err) {
        messages.push({
          role: "developer",
          content: JSON.stringify({ type: "observation", observation: JSON.stringify({ error: String(err?.message || err) }) }),
        });
      }
    }
  }
}
