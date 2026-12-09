import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { spawn } from 'node:child_process';

export const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';

const MealEstimate = z.object({
  is_food: z.boolean().describe('False if the photo does not show food or drink'),
  items: z.array(
    z.object({
      name: z.string(),
      portion: z.string().describe('Estimated portion, e.g. "3 strips" or "1 cup"'),
      kcal: z.number(),
    }),
  ),
  total_kcal: z.number(),
  protein_g: z.number(),
  carbs_g: z.number(),
  fat_g: z.number(),
  confidence: z.enum(['low', 'medium', 'high']),
  notes: z.string().describe('One short sentence on what drove the estimate'),
});

const SYSTEM = `You estimate the calories in a meal from the eater's own description and, usually, a photo.
Use the description to identify foods and the photo to judge portion sizes, cooking fats and anything the description left out.
When there is no photo, work from the description alone: use any amounts it gives, otherwise assume a typical adult portion and normal cooking.
Be consistent: the same meal photographed twice should get about the same number. Exact accuracy is less important than consistency, because the app calibrates your estimates against the person's real weight changes.
If the photo clearly isn't food, or a description without a photo isn't something people eat or drink, set is_food to false and the numbers to 0.`;

function userContent({ imageBase64, mediaType, description }) {
  const content = [];
  if (imageBase64) content.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data: imageBase64 } });
  content.push({
    type: 'text',
    text: imageBase64
      ? `The person says they are eating: ${description}`
      : `There is no photo. The person describes their meal as: ${description}`,
  });
  return content;
}

let client;

export async function estimateMeal({ imageBase64, mediaType, description }) {
  if (process.env.MOCK_AI === '1') return mockEstimate(description);
  if (!process.env.ANTHROPIC_API_KEY && process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return estimateViaClaudeCode({ imageBase64, mediaType, description });
  }

  client ??= new Anthropic();
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    output_config: { effort: 'low', format: betaZodOutputFormat(MealEstimate) },
    system: SYSTEM,
    messages: [
      {
        role: 'user',
        content: userContent({ imageBase64, mediaType, description }),
      },
    ],
  });

  if (response.stop_reason === 'refusal') {
    throw new EstimateError('Claude could not estimate this meal. Try a different photo.');
  }
  if (!response.parsed_output) {
    throw new EstimateError('Claude returned an unreadable estimate. Please try again.');
  }
  return response.parsed_output;
}

export class EstimateError extends Error {}

// The CLI's validator rejects the draft 2020-12 $schema tag zod adds.
const { $schema, ...CLI_SCHEMA } = z.toJSONSchema(MealEstimate);

// Subscription mode: runs the Claude Code CLI headless (signed in with a
// `claude setup-token` token in CLAUDE_CODE_OAUTH_TOKEN) and asks for the
// same structured estimate as the API path.
function estimateViaClaudeCode({ imageBase64, mediaType, description }) {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--json-schema', JSON.stringify(CLI_SCHEMA),
    '--system-prompt', SYSTEM,
    '--model', process.env.CLAUDE_CODE_MODEL || 'opus',
    '--tools', '',
    '--no-session-persistence',
  ];
  const message = {
    type: 'user',
    message: {
      role: 'user',
      content: userContent({ imageBase64, mediaType, description }),
    },
  };
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      // stream-json prints one event per line; the last "result" event holds the answer.
      const result = out.split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).findLast((e) => e?.type === 'result');
      if (!result || result.is_error) {
        return reject(new Error(`claude exited ${code}: ${(result ? JSON.stringify(result) : err || out).slice(0, 500)}`));
      }
      const parsed = MealEstimate.safeParse(result.structured_output);
      if (!parsed.success) {
        return reject(new EstimateError('Claude returned an unreadable estimate. Please try again.'));
      }
      resolve(parsed.data);
    });
    child.stdin.end(`${JSON.stringify(message)}\n`);
  });
}

// Deterministic stand-in used by tests and for running the app without an API key.
function mockEstimate(description) {
  const text = description.toLowerCase();
  const table = [
    ['bacon', 130], ['egg', 90], ['toast', 110], ['pizza', 285], ['burger', 550],
    ['salad', 150], ['rice', 200], ['chicken', 250], ['pasta', 400], ['apple', 95],
    ['banana', 105], ['coffee', 5], ['soda', 150], ['fries', 365], ['steak', 600],
  ];
  const items = table.filter(([k]) => text.includes(k)).map(([name, kcal]) => ({ name, portion: '1 serving', kcal }));
  if (!items.length) items.push({ name: description, portion: '1 serving', kcal: 400 });
  const total = items.reduce((s, i) => s + i.kcal, 0);
  return {
    is_food: true,
    items,
    total_kcal: total,
    protein_g: Math.round((total * 0.25) / 4),
    carbs_g: Math.round((total * 0.45) / 4),
    fat_g: Math.round((total * 0.3) / 9),
    confidence: 'low',
    notes: 'Mock estimate (MOCK_AI=1), not from Claude.',
  };
}
