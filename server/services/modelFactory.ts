import { generateText, Output, type LanguageModel } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { z } from 'zod';
import type { ConfigTestResult, ProviderId } from '../../shared/contracts.js';
import type {
  ModelFactoryPort,
  ModelRole,
  PlainTextRequest,
  StructuredObjectRequest,
} from '../ports/index.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';

export function createOpenRouterProvider(apiKey: string) {
  return createOpenAI({
    apiKey,
    baseURL: 'https://openrouter.ai/api/v1',
    headers: {
      'HTTP-Referer': process.env.FANYA_PUBLIC_URL || 'https://fanya-cloud.onrender.com',
      'X-Title': 'FANYA',
    },
  });
}

function stripReasoningAndFences(rawText: string): string {
  return rawText
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, '$1')
    .trim();
}

function extractBalancedJson(rawText: string): string | null {
  const cleaned = stripReasoningAndFences(rawText);
  if (!cleaned) return null;

  for (let start = 0; start < cleaned.length; start++) {
    const opener = cleaned[start];
    if (opener !== '{' && opener !== '[') continue;

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];

      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;

      if (ch === '{' || ch === '[') {
        depth += 1;
      } else if (ch === '}' || ch === ']') {
        depth -= 1;
        if (depth === 0) {
          const candidate = cleaned.slice(start, i + 1);
          try {
            JSON.parse(candidate);
            return candidate;
          } catch {
            break;
          }
        }
      }
    }
  }

  return null;
}

function buildJsonSchemaInstruction(schema: z.ZodTypeAny): string {
  try {
    const jsonSchema = z.toJSONSchema(schema as z.ZodType<unknown>);
    return JSON.stringify(jsonSchema, null, 2);
  } catch {
    return '';
  }
}

export class AiSdkModelFactory implements ModelFactoryPort {
  async resolveLanguageModel(role: ModelRole): Promise<{
    model: LanguageModel;
    provider: ProviderId;
    modelId: string;
  }> {
    const config = await getRuntimeConfig();
    const apiKey = getActiveApiKey(config);
    const modelId = role === 'builder' ? config.builderModel : config.fastModel;

    if (!apiKey) {
      throw new Error(
        `Nenhuma API key configurada para o provedor "${config.provider}". Abra "Configurar IA" para adicionar sua chave.`,
      );
    }

    switch (config.provider) {
      case 'openrouter': {
        const openrouter = createOpenRouterProvider(apiKey);
        return { model: openrouter.chat(modelId), provider: 'openrouter', modelId };
      }
      case 'gemini': {
        const google = createGoogleGenerativeAI({ apiKey });
        return { model: google(modelId), provider: 'gemini', modelId };
      }
      case 'openai': {
        const openai = createOpenAI({ apiKey });
        return { model: openai(modelId), provider: 'openai', modelId };
      }
      case 'anthropic': {
        const anthropic = createAnthropic({ apiKey });
        return { model: anthropic(modelId), provider: 'anthropic', modelId };
      }
    }
  }

  private async generateOpenRouterJsonFallback<TSchema extends z.ZodTypeAny>(
    model: LanguageModel,
    request: StructuredObjectRequest<TSchema>,
  ): Promise<z.infer<TSchema>> {
    const schemaText = buildJsonSchemaInstruction(request.schema);
    const strictSystem = [
      request.system,
      '',
      'INSTRUÇÃO ESTRITA DE FORMATO:',
      '- Responda EXCLUSIVAMENTE com um JSON válido puro (sem markdown, sem ```json, sem texto antes ou depois).',
      '- Siga exatamente os nomes de campos, tipos e estrutura do JSON Schema abaixo.',
      ...(schemaText ? [`JSON Schema:\n${schemaText}`] : []),
    ].join('\n');

    const fallback = await generateText({
      model,
      system: strictSystem,
      prompt: request.prompt,
      temperature: request.temperature,
    });

    const jsonSlice = extractBalancedJson(fallback.text);
    if (!jsonSlice) {
      throw new Error('O modelo OpenRouter não retornou JSON válido no modo de fallback.');
    }

    const parsed = JSON.parse(jsonSlice) as unknown;
    return request.schema.parse(parsed);
  }

  async generateStructuredObject<TSchema extends z.ZodTypeAny>(
    request: StructuredObjectRequest<TSchema>,
  ): Promise<z.infer<TSchema>> {
    const { model, provider } = await this.resolveLanguageModel(request.role);

    if (provider === 'openrouter') {
      try {
        const result = await generateText({
          model,
          system: request.system,
          prompt: request.prompt,
          temperature: request.temperature,
          output: Output.object({
            schema: request.schema as z.ZodType<z.infer<TSchema>>,
          }),
        });

        if (result.output !== undefined && result.output !== null) {
          return result.output as z.infer<TSchema>;
        }
      } catch {
        // Some free/community OpenRouter models reject json_schema or wrap JSON in markdown;
        // fall through to strict plain-text JSON prompt + balanced extraction.
      }

      return this.generateOpenRouterJsonFallback(model, request);
    }

    const result = await generateText({
      model,
      system: request.system,
      prompt: request.prompt,
      temperature: request.temperature,
      output: Output.object({
        schema: request.schema as z.ZodType<z.infer<TSchema>>,
      }),
    });

    if (result.output === undefined || result.output === null) {
      throw new Error('O modelo não retornou um objeto estruturado válido.');
    }

    return result.output as z.infer<TSchema>;
  }

  async generatePlainText(request: PlainTextRequest): Promise<string> {
    const { model } = await this.resolveLanguageModel(request.role);
    const result = await generateText({
      model,
      system: request.system,
      prompt: request.prompt,
      temperature: request.temperature,
    });
    return result.text;
  }

  async testConnection(): Promise<ConfigTestResult> {
    const config = await getRuntimeConfig();
    const modelId = config.fastModel;
    const startedAt = Date.now();

    try {
      const { model } = await this.resolveLanguageModel('fast');
      const result = await generateText({
        model,
        system: 'Responda em português com no máximo 6 palavras confirmando que a conexão está ativa.',
        prompt: 'Teste rápido de conexão FANYA.',
        maxOutputTokens: 32,
      });

      return {
        ok: true,
        provider: config.provider,
        model: modelId,
        latencyMs: Date.now() - startedAt,
        replyPreview: result.text.trim() || 'Conexão confirmada.',
      };
    } catch (err) {
      return {
        ok: false,
        provider: config.provider,
        model: modelId,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : 'Falha ao conectar com o provedor de IA.',
      };
    }
  }
}

export const modelFactory = new AiSdkModelFactory();
