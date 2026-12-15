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
import { OpenAiCompatibleProvider } from './providers';

test('OpenAI-compatible provider posts the messages and returns the reply', async () => {
  const fetchImpl = jest.fn(async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'hi' } }] }),
  })) as unknown as typeof fetch;
  const provider = new OpenAiCompatibleProvider(
    { baseUrl: 'http://localhost:8080/v1/', model: 'local-model' },
    fetchImpl,
  );
  const reply = await provider.complete([{ role: 'user', content: 'hello' }]);
  expect(reply).toBe('hi');
  const [[url, init]] = (fetchImpl as jest.Mock).mock.calls;
  expect(url).toBe('http://localhost:8080/v1/chat/completions');
  expect(init.headers.Authorization).toBeUndefined();
  expect(JSON.parse(init.body)).toEqual({
    model: 'local-model',
    messages: [{ role: 'user', content: 'hello' }],
    temperature: 0,
  });
  expect(provider.label).toBe('local-model (localhost:8080)');
});

test('OpenAI-compatible provider surfaces HTTP errors', async () => {
  const fetchImpl = jest.fn(async () => ({
    ok: false,
    status: 503,
  })) as unknown as typeof fetch;
  const provider = new OpenAiCompatibleProvider(
    { baseUrl: 'http://x/v1', model: 'm', apiKey: 'k' },
    fetchImpl,
  );
  await expect(provider.complete([])).rejects.toThrow('returned 503');
  expect((fetchImpl as jest.Mock).mock.calls[0][1].headers.Authorization).toBe(
    'Bearer k',
  );
});
