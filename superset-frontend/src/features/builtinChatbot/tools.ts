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
 * The compact tool profile: a few flat, short tools a small model can call
 * reliably, each mapped onto the full MCP tools. The prototype spike showed
 * small models fail on the raw MCP schemas (nested `request` wrappers, long
 * descriptions) but do well on flat `{search}` / `{dataset_id}` arguments.
 *
 * The bridge also keeps the canvas draft's token and revision itself, so the
 * model never has to copy them between calls.
 */
import type { McpCallResult } from './mcpClient';

export type ParamType = 'string' | 'integer' | 'enum';

export interface ToolParam {
  name: string;
  type: ParamType;
  description: string;
  required?: boolean;
  values?: string[];
}

export interface ToolSpec {
  name: string;
  description: string;
  params: ToolParam[];
  /** Write tools need an explicit confirm click before they run. */
  write: boolean;
}

export interface McpCaller {
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

export interface DraftState {
  canvasId?: number;
  token?: string;
  revision?: number;
  url?: string;
}

export interface ToolResult {
  ok: boolean;
  /** What goes back to the model: small, flat JSON. */
  data: unknown;
  /** Set when the canvas draft URL changed, so the UI can follow it. */
  navigateTo?: string;
}

export class ToolArgumentError extends Error {}

const AGGREGATE =
  /^\s*(SUM|AVG|MIN|MAX|COUNT|COUNT_DISTINCT)\s*\(\s*(.+?)\s*\)\s*$/i;

/** A saved metric name stays a string; an aggregate becomes an ad-hoc metric. */
export function toMetric(metric: string): unknown {
  const match = AGGREGATE.exec(metric);
  if (!match) {
    return metric;
  }
  const [, fn, column] = match;
  return {
    expressionType: 'SQL',
    sqlExpression: `${fn.toUpperCase()}(${column})`,
    label: `${fn.toUpperCase()}(${column})`,
  };
}

export interface DatasetInfo {
  id: number;
  name: string;
  columns: { name: string; temporal: boolean }[];
  metrics: string[];
}

/** The dataset's own spelling of `column`, or an error listing the columns. */
export function matchColumn(info: DatasetInfo, column: string): string {
  const wanted = column.trim().toLowerCase();
  const match = info.columns.find(c => c.name.toLowerCase() === wanted);
  if (!match) {
    throw new ToolArgumentError(
      `${info.name} has no column "${column}". Columns: ${info.columns.map(c => c.name).join(', ')}`,
    );
  }
  return match.name;
}

/** Checks a metric against the dataset and returns the binding form. */
export function checkMetric(info: DatasetInfo, metric: string): unknown {
  const match = AGGREGATE.exec(metric);
  if (match) {
    const [, fn, column] = match;
    if (column !== '*') {
      const name = matchColumn(info, column);
      return toMetric(`${fn}(${name})`);
    }
    return toMetric(metric);
  }
  const saved = info.metrics.find(
    m => m.toLowerCase() === metric.trim().toLowerCase(),
  );
  if (!saved) {
    throw new ToolArgumentError(
      `${info.name} has no saved metric "${metric}". Saved metrics: ${info.metrics.join(', ')}; or use SUM(column).`,
    );
  }
  return saved;
}

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'list_datasets',
    description: 'Find datasets by name. Returns id and name.',
    params: [
      { name: 'search', type: 'string', description: 'Words in the name' },
    ],
    write: false,
  },
  {
    name: 'get_dataset',
    description:
      'Columns and saved metrics of one dataset. Call before add_chart.',
    params: [
      {
        name: 'dataset',
        type: 'string',
        description: 'Dataset name or id',
        required: true,
      },
    ],
    write: false,
  },
  {
    name: 'list_charts',
    description: 'Find saved charts by name. Returns id, name, type.',
    params: [
      { name: 'search', type: 'string', description: 'Words in the name' },
    ],
    write: false,
  },
  {
    name: 'list_dashboards',
    description: 'Find dashboards by title. Returns id and title.',
    params: [
      { name: 'search', type: 'string', description: 'Words in the title' },
    ],
    write: false,
  },
  {
    name: 'create_canvas',
    description:
      'Create a new canvas and open a draft of it. Later add_* calls go to this draft.',
    params: [
      {
        name: 'title',
        type: 'string',
        description: 'Canvas title',
        required: true,
      },
    ],
    write: true,
  },
  {
    name: 'add_markdown',
    description: 'Add a text block (Markdown) to the current canvas draft.',
    params: [
      {
        name: 'text',
        type: 'string',
        description: 'Markdown text',
        required: true,
      },
    ],
    write: true,
  },
  {
    name: 'add_chart',
    description:
      'Add a bar or line chart of one metric by one column to the current canvas draft.',
    params: [
      {
        name: 'title',
        type: 'string',
        description: 'Chart title',
        required: true,
      },
      {
        name: 'dataset',
        type: 'string',
        description: 'Dataset name or id',
        required: true,
      },
      {
        name: 'chart_type',
        type: 'enum',
        values: ['bar', 'line'],
        description: 'bar or line',
        required: true,
      },
      {
        name: 'metric',
        type: 'string',
        description: 'A saved metric name, or SUM(col) / AVG(col) / COUNT(*)',
        required: true,
      },
      {
        name: 'group_by',
        type: 'string',
        description: 'Column for the x axis',
        required: true,
      },
      {
        name: 'time_grain',
        type: 'enum',
        values: ['P1D', 'P1W', 'P1M', 'P3M', 'P1Y'],
        description: 'Only when group_by is a date column',
      },
    ],
    write: true,
  },
  {
    name: 'publish_canvas',
    description:
      'Publish the current canvas draft. Only when the user asks to publish.',
    params: [],
    write: true,
  },
];

const SPEC_BY_NAME = new Map(TOOL_SPECS.map(spec => [spec.name, spec]));

export function getToolSpec(name: string): ToolSpec | undefined {
  return SPEC_BY_NAME.get(name);
}

/** Validates and coerces the model's arguments against a tool's params. */
export function normalizeArgs(
  spec: ToolSpec,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const input = raw ?? {};
  spec.params.forEach(param => {
    let value = input[param.name];
    if (value === undefined || value === null || value === '') {
      if (param.required) {
        throw new ToolArgumentError(`${param.name} is required`);
      }
      return;
    }
    if (param.type === 'integer') {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isInteger(num)) {
        throw new ToolArgumentError(`${param.name} must be an integer`);
      }
      value = num;
    } else {
      value = String(value);
      if (param.type === 'enum' && !param.values!.includes(value as string)) {
        throw new ToolArgumentError(
          `${param.name} must be one of ${param.values!.join(', ')}`,
        );
      }
    }
    args[param.name] = value;
  });
  return args;
}

/** "video games" -> "video": a looser retry term, or undefined. */
export function fallbackTerm(search: unknown): string | undefined {
  if (typeof search !== 'string') return undefined;
  const first = search
    .trim()
    .split(/[\s_-]+/)[0]
    ?.replace(/s$/i, '');
  return first && first.length >= 3 && first !== search.trim()
    ? first
    : undefined;
}

/**
 * MCP returns absolute URLs built from the server's configured base URL,
 * which may not be the address the browser uses; keep only the app path.
 */
export function appPath(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url) return undefined;
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/]+(\/.*)?$/i.exec(url);
  return match ? match[1] || '/' : url;
}

function asList(data: unknown, key: string): any[] {
  if (Array.isArray(data)) return data;
  const value = (data as Record<string, unknown> | undefined)?.[key];
  return Array.isArray(value) ? value : [];
}

function errorOf(result: McpCallResult): string | undefined {
  if (result.isError) {
    return result.text || 'Tool failed';
  }
  const data = result.data as Record<string, unknown> | undefined;
  if (data && typeof data === 'object' && typeof data.error === 'string') {
    const details = data.errors ? ` ${JSON.stringify(data.errors)}` : '';
    return `${data.error}${details}`;
  }
  return undefined;
}

/**
 * Executes compact tools against the MCP service, as the logged-in user.
 */
export class ToolBridge {
  private mcp: McpCaller;

  draft: DraftState = {};

  constructor(mcp: McpCaller) {
    this.mcp = mcp;
  }

  private async call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ data: any; error?: string }> {
    const result = await this.mcp.callTool(name, args);
    return { data: result.data, error: errorOf(result) };
  }

  private requireDraft(): Required<Pick<DraftState, 'token' | 'revision'>> {
    if (!this.draft.token || this.draft.revision === undefined) {
      throw new ToolArgumentError(
        'No canvas draft is open. Call create_canvas first.',
      );
    }
    return { token: this.draft.token, revision: this.draft.revision };
  }

  private datasets = new Map<number, DatasetInfo>();

  /**
   * Resolves a dataset by id or by name, so the model doesn't have to chain
   * list_datasets -> id -> get_dataset (the step small models get wrong).
   */
  async resolveDataset(ref: unknown): Promise<DatasetInfo> {
    let id = Number(ref);
    if (!Number.isInteger(id)) {
      const name = String(ref ?? '').trim();
      const found = await this.execute('list_datasets', { search: name });
      const candidates = (found.ok ? found.data : []) as {
        id: number;
        name: string;
      }[];
      const wanted = name.toLowerCase().replace(/[\s-]+/g, '_');
      const exact = candidates.find(c => c.name?.toLowerCase() === wanted);
      const pick =
        exact ?? (candidates.length === 1 ? candidates[0] : undefined);
      if (!pick) {
        throw new ToolArgumentError(
          candidates.length
            ? `Several datasets match "${name}": ${candidates.map(c => c.name).join(', ')}`
            : `No dataset matches "${name}". Use list_datasets.`,
        );
      }
      ({ id } = pick);
    }
    const cached = this.datasets.get(id);
    if (cached) return cached;
    const { data, error } = await this.call('get_dataset_info', {
      request: { identifier: id },
    });
    if (error) throw new ToolArgumentError(error);
    const info: DatasetInfo = {
      id: data?.id ?? id,
      name: data?.table_name,
      columns: asList(data, 'columns')
        .slice(0, 60)
        .map(c => ({ name: c.column_name, temporal: !!c.is_dttm })),
      metrics: asList(data, 'metrics')
        .slice(0, 30)
        .map(m => m.metric_name),
    };
    this.datasets.set(info.id, info);
    return info;
  }

  private async applyOps(ops: Record<string, unknown>[]): Promise<ToolResult> {
    const { token, revision } = this.requireDraft();
    const { data, error } = await this.call('apply_canvas_draft_ops', {
      token,
      revision,
      ops,
    });
    if (error) {
      return { ok: false, data: { error } };
    }
    if (typeof data?.draft_revision === 'number') {
      this.draft.revision = data.draft_revision;
    }
    return { ok: true, data: { added: true, draft_url: this.draft.url } };
  }

  async execute(
    name: string,
    rawArgs: Record<string, unknown> | undefined,
  ): Promise<ToolResult> {
    const spec = getToolSpec(name);
    if (!spec) {
      return {
        ok: false,
        data: {
          error: `Unknown tool ${name}. Tools: ${TOOL_SPECS.map(s => s.name).join(', ')}`,
        },
      };
    }
    let args: Record<string, unknown>;
    try {
      args = normalizeArgs(spec, rawArgs);
    } catch (error) {
      return { ok: false, data: { error: (error as Error).message } };
    }
    try {
      return await this.run(name, args);
    } catch (error) {
      return { ok: false, data: { error: (error as Error).message } };
    }
  }

  private async run(
    name: string,
    args: Record<string, any>,
  ): Promise<ToolResult> {
    switch (name) {
      case 'list_datasets': {
        const search = (term?: string) =>
          this.call('list_datasets', {
            request: {
              ...(term ? { search: term } : {}),
              page_size: 10,
              select_columns: ['id', 'table_name'],
            },
          });
        let { data, error } = await search(args.search);
        // Small models search in plain words ("video games") for names like
        // video_game_sales; retry with the first word's stem.
        const stem = fallbackTerm(args.search);
        if (!error && !asList(data, 'datasets').length && stem) {
          ({ data, error } = await search(stem));
        }
        if (error) return { ok: false, data: { error } };
        return {
          ok: true,
          data: asList(data, 'datasets').map(d => ({
            id: d.id,
            name: d.table_name,
          })),
        };
      }
      case 'get_dataset': {
        const info = await this.resolveDataset(args.dataset);
        return {
          ok: true,
          data: {
            id: info.id,
            name: info.name,
            columns: info.columns.map(c =>
              c.temporal ? `${c.name} (date)` : c.name,
            ),
            metrics: info.metrics,
          },
        };
      }
      case 'list_charts': {
        const { data, error } = await this.call('list_charts', {
          request: {
            ...(args.search ? { search: args.search } : {}),
            page_size: 10,
            select_columns: ['id', 'slice_name', 'viz_type'],
          },
        });
        if (error) return { ok: false, data: { error } };
        return {
          ok: true,
          data: asList(data, 'charts').map(c => ({
            id: c.id,
            name: c.slice_name,
            type: c.viz_type,
          })),
        };
      }
      case 'list_dashboards': {
        const { data, error } = await this.call('list_dashboards', {
          request: {
            ...(args.search ? { search: args.search } : {}),
            page_size: 10,
            select_columns: ['id', 'dashboard_title'],
          },
        });
        if (error) return { ok: false, data: { error } };
        return {
          ok: true,
          data: asList(data, 'dashboards').map(d => ({
            id: d.id,
            title: d.dashboard_title,
          })),
        };
      }
      case 'create_canvas': {
        const created = await this.call('create_canvas', { title: args.title });
        if (created.error) return { ok: false, data: { error: created.error } };
        const canvasId = created.data?.id;
        const draft = await this.call('create_canvas_draft', {
          canvas_id: canvasId,
        });
        if (draft.error) return { ok: false, data: { error: draft.error } };
        this.draft = {
          canvasId,
          token: draft.data?.token,
          revision: draft.data?.draft_revision ?? draft.data?.revision,
          url: appPath(draft.data?.url),
        };
        return {
          ok: true,
          data: { canvas_id: canvasId, draft_url: this.draft.url },
          navigateTo: this.draft.url,
        };
      }
      case 'add_markdown':
        return this.applyOps([
          {
            op: 'add',
            widgetType: 'markdown',
            props: { content: args.text },
          },
        ]);
      case 'add_chart': {
        const info = await this.resolveDataset(args.dataset);
        const groupBy = matchColumn(info, args.group_by);
        const metric = checkMetric(info, args.metric);
        return this.applyOps([
          {
            op: 'add',
            widgetType: 'echarts',
            name: args.title,
            props: {
              chartType: args.chart_type,
              dataBinding: {
                datasetId: info.id,
                metrics: [metric],
                dimensions: [groupBy],
                ...(args.time_grain ? { timeGrain: args.time_grain } : {}),
                rowLimit: 100,
              },
            },
          },
        ]);
      }
      case 'publish_canvas': {
        const { token, revision } = this.requireDraft();
        const { data, error } = await this.call('commit_canvas_draft', {
          token,
          revision,
        });
        if (error) return { ok: false, data: { error } };
        this.draft = {};
        return {
          ok: true,
          data: { published: true, url: appPath(data?.url) },
          navigateTo: appPath(data?.url),
        };
      }
      default:
        return { ok: false, data: { error: `Unknown tool ${name}` } };
    }
  }
}
