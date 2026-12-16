import { generateText, Output, type LanguageModel } from 'ai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import type { z } from 'zod';
import type { ConfigTestResult } from '../../shared/contracts.js';
import type {
  ModelFactoryPort,
  ModelRole,
  PlainTextRequest,
  StructuredObjectRequest,
} from '../ports/index.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';

export class AiSdkModelFactory implements ModelFactoryPort {
  async resolveLanguageModel(role: ModelRole): Promise<{
    model: LanguageModel;
    provider: 'gemini' | 'openai' | 'anthropic';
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

  async generateStructuredObject<TSchema extends z.ZodTypeAny>(
    request: StructuredObjectRequest<TSchema>,
  ): Promise<z.infer<TSchema>> {
    const { model } = await this.resolveLanguageModel(request.role);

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
