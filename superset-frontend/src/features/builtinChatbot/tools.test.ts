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
import type { McpCallResult } from './mcpClient';
import {
  appPath,
  fallbackTerm,
  normalizeArgs,
  getToolSpec,
  toMetric,
  ToolBridge,
} from './tools';

const ok = (data: unknown): McpCallResult => ({
  isError: false,
  data,
  text: '',
});

function fakeMcp(responses: Record<string, (args: any) => McpCallResult>) {
  const calls: { name: string; args: any }[] = [];
  return {
    calls,
    callTool: jest.fn(async (name: string, args: any) => {
      calls.push({ name, args });
      const handler = responses[name];
      if (!handler) throw new Error(`unexpected ${name}`);
      return handler(args);
    }),
  };
}

test('normalizeArgs coerces integers, checks enums and required params', () => {
  const spec = getToolSpec('add_chart')!;
  expect(
    normalizeArgs(spec, {
      title: 'T',
      dataset: 7,
      chart_type: 'bar',
      metric: 'count',
      group_by: 'genre',
      extra: 'ignored',
    }),
  ).toEqual({
    title: 'T',
    dataset: '7',
    chart_type: 'bar',
    metric: 'count',
    group_by: 'genre',
  });
  expect(() =>
    normalizeArgs(spec, {
      title: 'T',
      dataset: 'x',
      chart_type: 'pie',
      metric: 'count',
      group_by: 'g',
    }),
  ).toThrow('chart_type must be one of bar, line');
  expect(() => normalizeArgs(spec, { title: 'T' })).toThrow(
    'dataset is required',
  );
});

test('toMetric keeps saved metrics and wraps aggregates', () => {
  expect(toMetric('count')).toBe('count');
  expect(toMetric('sum(global_sales)')).toEqual({
    expressionType: 'SQL',
    sqlExpression: 'SUM(global_sales)',
    label: 'SUM(global_sales)',
  });
});

test('read tools wrap the MCP request shape and shrink the result', async () => {
  const mcp = fakeMcp({
    list_datasets: () =>
      ok({
        datasets: [{ id: 3, table_name: 'video_game_sales', extra: 'x' }],
      }),
    get_dataset_info: () =>
      ok({
        id: 3,
        table_name: 'video_game_sales',
        columns: [
          { column_name: 'genre', is_dttm: false },
          { column_name: 'year', is_dttm: true },
        ],
        metrics: [{ metric_name: 'count' }],
      }),
  });
  const bridge = new ToolBridge(mcp);
  expect(await bridge.execute('list_datasets', { search: 'video' })).toEqual({
    ok: true,
    data: [{ id: 3, name: 'video_game_sales' }],
  });
  expect(mcp.calls[0]).toEqual({
    name: 'list_datasets',
    args: {
      request: {
        search: 'video',
        page_size: 10,
        select_columns: ['id', 'table_name'],
      },
    },
  });
  expect((await bridge.execute('get_dataset', { dataset: 3 })).data).toEqual({
    id: 3,
    name: 'video_game_sales',
    columns: ['genre', 'year (date)'],
    metrics: ['count'],
  });
});

test('canvas tools keep the draft token and revision in the bridge', async () => {
  let revision = 1;
  const mcp = fakeMcp({
    create_canvas: () => ok({ id: 9, url: 'http://h/canvas/9/', revision: 1 }),
    list_datasets: () =>
      ok({ datasets: [{ id: 3, table_name: 'video_game_sales' }] }),
    get_dataset_info: () =>
      ok({
        id: 3,
        table_name: 'video_game_sales',
        columns: [{ column_name: 'Genre' }, { column_name: 'global_sales' }],
        metrics: [{ metric_name: 'count' }],
      }),
    create_canvas_draft: () =>
      ok({
        token: 'tk',
        canvas_id: 9,
        draft_revision: 1,
        url: 'http://h/canvas/9/?draft=tk',
      }),
    apply_canvas_draft_ops: args => {
      expect(args.revision).toBe(revision);
      revision += 1;
      return ok({ token: 'tk', draft_revision: revision });
    },
    commit_canvas_draft: () => ok({ url: 'http://h/canvas/9/' }),
  });
  const bridge = new ToolBridge(mcp);

  const created = await bridge.execute('create_canvas', { title: 'Games' });
  expect(created.navigateTo).toBe('/canvas/9/?draft=tk');
  expect(bridge.draft).toEqual({
    canvasId: 9,
    token: 'tk',
    revision: 1,
    url: '/canvas/9/?draft=tk',
  });

  await bridge.execute('add_markdown', { text: '# Hello' });
  const rejected = await bridge.execute('add_chart', {
    title: 'Sales by year',
    dataset: 'video game sales',
    chart_type: 'line',
    metric: 'SUM(global_sales)',
    group_by: 'year',
  });
  expect(rejected).toEqual({
    ok: false,
    data: {
      error:
        'video_game_sales has no column "year". Columns: Genre, global_sales',
    },
  });
  await bridge.execute('add_chart', {
    title: 'Sales by genre',
    dataset: 'video game sales',
    chart_type: 'bar',
    metric: 'sum(global_sales)',
    group_by: 'genre',
  });
  const writes = mcp.calls.filter(c =>
    ['apply_canvas_draft_ops', 'commit_canvas_draft'].includes(c.name),
  );
  const [markdownCall, chartCall] = writes;
  expect(markdownCall.args).toEqual({
    token: 'tk',
    revision: 1,
    ops: [{ op: 'add', widgetType: 'markdown', props: { content: '# Hello' } }],
  });
  expect(chartCall.args.revision).toBe(2);
  expect(chartCall.args.ops[0]).toEqual({
    op: 'add',
    widgetType: 'echarts',
    name: 'Sales by genre',
    props: {
      chartType: 'bar',
      dataBinding: {
        datasetId: 3,
        metrics: [
          {
            expressionType: 'SQL',
            sqlExpression: 'SUM(global_sales)',
            label: 'SUM(global_sales)',
          },
        ],
        dimensions: ['Genre'],
        rowLimit: 100,
      },
    },
  });

  const published = await bridge.execute('publish_canvas', {});
  expect(mcp.calls.filter(c => c.name === 'get_dataset_info')).toHaveLength(1);
  expect(mcp.calls[mcp.calls.length - 1]).toEqual({
    name: 'commit_canvas_draft',
    args: { token: 'tk', revision: 3 },
  });
  expect(published).toEqual({
    ok: true,
    data: { published: true, url: '/canvas/9/' },
    navigateTo: '/canvas/9/',
  });
  expect(bridge.draft).toEqual({});
});

test('draft tools without a draft, unknown tools and MCP errors fail softly', async () => {
  const mcp = fakeMcp({
    list_charts: () => ({ isError: true, data: 'denied', text: 'denied' }),
    create_canvas: () =>
      ok({ error: 'Invalid canvas', errors: { title: ['missing'] } }),
  });
  const bridge = new ToolBridge(mcp);
  expect(await bridge.execute('add_markdown', { text: 'x' })).toEqual({
    ok: false,
    data: { error: 'No canvas draft is open. Call create_canvas first.' },
  });
  expect((await bridge.execute('drop_tables', {})).ok).toBe(false);
  expect(await bridge.execute('list_charts', {})).toEqual({
    ok: false,
    data: { error: 'denied' },
  });
  expect(await bridge.execute('create_canvas', { title: 'x' })).toEqual({
    ok: false,
    data: { error: 'Invalid canvas {"title":["missing"]}' },
  });
  expect(mcp.calls.map(c => c.name)).toEqual(['list_charts', 'create_canvas']);
});

test('list_datasets retries a multi-word search with its first word', async () => {
  const mcp = fakeMcp({
    list_datasets: args =>
      ok({
        datasets:
          args.request.search === 'video'
            ? [{ id: 3, table_name: 'video_game_sales' }]
            : [],
      }),
  });
  const bridge = new ToolBridge(mcp);
  expect(
    (await bridge.execute('list_datasets', { search: 'video games' })).data,
  ).toEqual([{ id: 3, name: 'video_game_sales' }]);
  expect(fallbackTerm('births')).toBe('birth');
  expect(fallbackTerm('ab')).toBeUndefined();
});

test('appPath keeps only the path of absolute URLs', () => {
  expect(appPath('http://0.0.0.0:8080/canvas/2/#draft=x')).toBe(
    '/canvas/2/#draft=x',
  );
  expect(appPath('https://h.example')).toBe('/');
  expect(appPath('/canvas/2/')).toBe('/canvas/2/');
  expect(appPath(undefined)).toBeUndefined();
});
