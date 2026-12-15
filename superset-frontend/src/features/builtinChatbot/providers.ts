/**
 * Licensed to the Apache Software Foundation (ASF) under one
 * or more contributor license agreements.  See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership.  The ASF licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License.  You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

/**
 * Model providers. WebLLM runs a small open-weight model on the user's GPU
 * (WebGPU), loaded lazily the first time the chat is used, so neither the
 * runtime nor the weights touch the main bundle. The OpenAI-compatible
 * provider is the operator-configured alternative and the no-WebGPU fallback.
 */
import type { ChatMessage, LlmProvider } from './agent';

export const DEFAULT_WEBLLM_MODEL = 'Qwen3-1.7B-q4f16_1-MLC';

export function hasWebGpu(): boolean {
  return typeof navigator !== 'undefined' && 'gpu' in navigator;
}

export interface LoadProgress {
  progress: number;
  text: string;
}

export class WebLlmProvider implements LlmProvider {
  readonly label: string;

  private model: string;

  private engine: any;

  constructor(model = DEFAULT_WEBLLM_MODEL) {
    this.model = model;
    this.label = `${model} (in your browser)`;
  }

  async load(onProgress?: (p: LoadProgress) => void): Promise<void> {
    if (this.engine) return;
    const webllm = await import(
      /* webpackChunkName: "builtin-chat-webllm" */ '@mlc-ai/web-llm'
    );
    this.engine = await webllm.CreateMLCEngine(this.model, {
      initProgressCallback: (report: { progress: number; text: string }) =>
        onProgress?.({ progress: report.progress, text: report.text }),
    });
  }

  async complete(messages: ChatMessage[]): Promise<string> {
    await this.load();
    const reply = await this.engine.chat.completions.create({
      messages,
      temperature: 0,
      max_tokens: 768,
      // Qwen3: answer directly, no <think> section.
      extra_body: { enable_thinking: false },
    });
    return reply.choices?.[0]?.message?.content ?? '';
  }
}

export interface OpenAiCompatibleConfig {
  /** Base URL, e.g. https://llm.internal.example/v1 */
  baseUrl: string;
  model: string;
  /** Optional; prefer a gateway that authenticates by session instead. */
  apiKey?: string;
}

export class OpenAiCompatibleProvider implements LlmProvider {
  readonly label: string;

  private config: OpenAiCompatibleConfig;

  private fetchImpl: typeof fetch;

  constructor(config: OpenAiCompatibleConfig, fetchImpl?: typeof fetch) {
    this.config = config;
    this.label = `${config.model} (${new URL(config.baseUrl, 'http://x').host})`;
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args));
  }

  async complete(
    messages: ChatMessage[],
    signal?: AbortSignal,
  ): Promise<string> {
    const url = `${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(this.config.apiKey
          ? { Authorization: `Bearer ${this.config.apiKey}` }
          : {}),
      },
      body: JSON.stringify({
        model: this.config.model,
        messages,
        temperature: 0,
      }),
    });
    if (!response.ok) {
      throw new Error(`Model endpoint returned ${response.status}`);
    }
    const json = await response.json();
    return json?.choices?.[0]?.message?.content ?? '';
  }
}
