/**
 * SubQ Savant smoke test: one request through the OpenAI SDK.
 * Run: npx tsx scripts/subq-smoke.ts "your prompt"
 * Reads SUBQ_API_KEY (and optional SUBQ_BASE_URL, SUBQ_MODEL) from .env.
 */
import OpenAI from "openai";

process.loadEnvFile(".env");

const client = new OpenAI({
  apiKey: process.env.SUBQ_API_KEY,
  baseURL: process.env.SUBQ_BASE_URL ?? "https://api.subq.ai/v1",
});

const prompt =
  process.argv[2] ?? "In two sentences, what is sheaf cohomology useful for?";

const response = await client.responses.create({
  model: process.env.SUBQ_MODEL ?? "subq-savant-latest",
  input: prompt,
});

console.log(`model: ${response.model}`);
console.log(response.output_text);
