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
 * The chat session: transcript, provider, MCP bridge and pending
 * confirmation, kept outside React so it survives the panel closing and
 * moving between display modes.
 */
import { SupersetClient } from '@superset-ui/core';
import { navigation } from 'src/core';
import {
  ChatAgent,
  LlmProvider,
  ParsedToolCall,
  TranscriptEntry,
} from './agent';
import { McpClient } from './mcpClient';
import {
  DEFAULT_WEBLLM_MODEL,
  hasWebGpu,
  LoadProgress,
  OpenAiCompatibleProvider,
  WebLlmProvider,
} from './providers';
import { ToolBridge } from './tools';

export interface ChatbotConfig {
  provider: 'webllm' | 'openai';
  webllm_model: string;
  openai_base_url?: string;
  openai_model?: string;
  mcp_url: string;
  /** Ask before each write tool runs (default off: writes land in a draft). */
  confirm_writes?: boolean;
}

export type SessionStatus =
  | { state: 'idle' }
  | { state: 'loading'; progress: number; text: string }
  | { state: 'thinking' }
  | { state: 'error'; message: string };

export interface SessionSnapshot {
  entries: TranscriptEntry[];
  status: SessionStatus;
  pending?: ParsedToolCall;
  providerLabel?: string;
  configured: boolean;
}

type Listener = () => void;

async function fetchToken(): Promise<string> {
  const { json } = await SupersetClient.post({
    endpoint: '/api/v1/chatbot/mcp_token/',
  });
  return (json as { token: string }).token;
}

async function fetchConfig(): Promise<ChatbotConfig> {
  const { json } = await SupersetClient.get({
    endpoint: '/api/v1/chatbot/config/',
  });
  const config = (json as { result: ChatbotConfig }).result;
  // Prototype knob: try another in-browser model without a redeploy.
  const model = window.localStorage?.getItem('builtinChatbot.webllmModel');
  return model ? { ...config, webllm_model: model } : config;
}

function toAppPath(url: string): string {
  try {
    const parsed = new URL(url, window.location.origin);
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

export class ChatSession {
  private listeners = new Set<Listener>();

  private snapshot: SessionSnapshot = {
    entries: [],
    status: { state: 'idle' },
    configured: false,
  };

  private agent: ChatAgent | undefined;

  private provider: LlmProvider | undefined;

  private confirmWrites = false;

  private resolveConfirm: ((ok: boolean) => void) | undefined;

  subscribe = (listener: Listener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.snapshot;

  private update(patch: Partial<SessionSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.listeners.forEach(listener => listener());
  }

  private push(entry: TranscriptEntry) {
    this.update({ entries: [...this.snapshot.entries, entry] });
  }

  private async ensureAgent(): Promise<ChatAgent> {
    if (this.agent) return this.agent;
    const config = await fetchConfig();
    this.confirmWrites = !!config.confirm_writes;
    const mcp = new McpClient({
      url: config.mcp_url,
      getToken: () => fetchToken(),
    });
    const bridge = new ToolBridge(mcp);
    if (config.provider === 'openai' || !hasWebGpu()) {
      if (!config.openai_base_url || !config.openai_model) {
        throw new Error(
          'This browser has no WebGPU and no model endpoint is configured.',
        );
      }
      this.provider = new OpenAiCompatibleProvider({
        baseUrl: config.openai_base_url,
        model: config.openai_model,
      });
    } else {
      const webllm = new WebLlmProvider(
        config.webllm_model || DEFAULT_WEBLLM_MODEL,
      );
      this.update({
        status: { state: 'loading', progress: 0, text: 'Loading model' },
      });
      await webllm.load((p: LoadProgress) =>
        this.update({
          status: { state: 'loading', progress: p.progress, text: p.text },
        }),
      );
      this.provider = webllm;
    }
    this.agent = new ChatAgent(this.provider, bridge);
    try {
      this.agent.datasets = await bridge.listDatasetNames();
    } catch {
      // The list is a hint; the tools still resolve names on their own.
    }
    this.update({ providerLabel: this.provider.label, configured: true });
    return this.agent;
  }

  async send(text: string) {
    if (!text.trim() || this.snapshot.status.state === 'thinking') return;
    this.push({ kind: 'user', text });
    try {
      const agent = await this.ensureAgent();
      this.update({ status: { state: 'thinking' } });
      await agent.send(text, {
        // Writes run as the user and land in an unsaved draft, so asking
        // before each one is opt-in (BUILTIN_CHATBOT_CONFIRM_WRITES).
        confirm: call =>
          this.confirmWrites
            ? new Promise<boolean>(resolve => {
                this.resolveConfirm = resolve;
                this.update({ pending: call });
              })
            : Promise.resolve(true),
        onEntry: entry => this.push(entry),
        onNavigate: url => navigation.navigateTo(toAppPath(url)),
      });
      this.update({ status: { state: 'idle' } });
    } catch (error) {
      this.update({
        status: { state: 'error', message: (error as Error).message },
      });
    }
  }

  answer(ok: boolean) {
    const resolve = this.resolveConfirm;
    this.resolveConfirm = undefined;
    this.update({ pending: undefined });
    resolve?.(ok);
  }
}

export const session = new ChatSession();
