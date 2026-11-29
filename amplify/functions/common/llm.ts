/**
 * Shared Bedrock helpers: chat completion and strict-JSON completion.
 * Default model is a cheap Haiku inference profile (overridable via MODEL_ID).
 */
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { recordUsage, tokensFrom } from './usage';

const bedrock = new BedrockRuntimeClient({ region: process.env.AWS_REGION });
export const DEFAULT_MODEL = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';
export const modelId = () => process.env.MODEL_ID || DEFAULT_MODEL;

export async function complete(system: string, user: string, maxTokens = 1000, temperature = 0): Promise<string> {
    const t0 = Date.now();
    const res = await bedrock.send(new InvokeModelCommand({
        modelId: modelId(),
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({
            anthropic_version: 'bedrock-2023-05-31',
            max_tokens: maxTokens,
            temperature,
            system,
            messages: [{ role: 'user', content: user }],
        }),
    }));
    const body = JSON.parse(new TextDecoder().decode(res.body));
    // R3b: per-call token usage for cost reporting (best-effort, never throws).
    await recordUsage({ modelId: modelId(), ...tokensFrom(body), latencyMs: Date.now() - t0 }).catch(() => undefined);
    return body.content?.[0]?.text ?? '';
}

/** Asks for JSON and parses the first {...} or [...] block in the reply. */
export async function completeJson<T>(system: string, user: string, maxTokens = 1500): Promise<T> {
    const text = await complete(`${system}\nRespond with valid JSON only. No prose, no code fences.`, user, maxTokens);
    const m = text.match(/[\[{][\s\S]*[\]}]/);
    if (!m) throw new Error(`LLM did not return JSON: ${text.slice(0, 200)}`);
    return JSON.parse(m[0]) as T;
}
