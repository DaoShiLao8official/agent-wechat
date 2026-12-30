/**
 * dsh-agent-group-chat · Host Plugin (Cordis)
 *
 * Mounts the WeChat-style multi-agent group chat & direct messaging UI and API
 * routes onto DeepSeek Harness's authenticated connection Fetch layer, and binds
 * the group chat engine to the active DSH profile's in-process Cordis services
 * (ctx.agents, ctx.llm, ctx.sessions, ctx.agentDefaultModel, ctx.permissionPresets).
 */

import {
  setDshContext,
  invokeGroupChatTool,
  readAppHtml,
  disposeEngine,
} from './engine.js';

export const name = 'agent-group-chat';

export const inject = ['connection'];

const PREFIX = '/api/agent-group-chat';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function fail(error, status = 400) {
  const message = error instanceof Error ? error.message : String(error);
  return json({ error: message }, status);
}

function logInfo(ctx, ...args) {
  try {
    ctx.logger?.('agent-group-chat')?.info?.(...args);
  } catch {
    // ignore logger errors
  }
}

export function apply(ctx) {
  setDshContext(ctx);

  const registerRoute = (subPath, methods, handler, label) => {
    ctx.effect(
      () =>
        ctx.connection.fetch.register({
          path: PREFIX + subPath,
          methods,
          requestBody: 'buffered',
          fetch: async (request) => {
            try {
              return await handler(request);
            } catch (error) {
              return fail(error, 500);
            }
          },
        }),
      `agent-group-chat: ${label}`,
    );
  };

  registerRoute(
    '/ui',
    ['GET'],
    async () => {
      const html = readAppHtml();
      return new Response(html, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        },
      });
    },
    'ui',
  );

  registerRoute(
    '/tool',
    ['POST'],
    async (request) => {
      const body = await request.json();
      const toolName = typeof body?.name === 'string' ? body.name.trim() : '';
      const args = body?.arguments && typeof body.arguments === 'object' ? body.arguments : {};
      if (!toolName) {
        return fail('Missing tool name', 400);
      }
      const result = await invokeGroupChatTool(toolName, args);
      return json(result, 200);
    },
    'tool',
  );

  registerRoute(
    '/health',
    ['GET'],
    async () =>
      json({
        ok: true,
        runtime: 'deepseek-harness',
        hasAgents: Boolean(ctx.get?.('agents') || ctx.agents),
        hasLlm: Boolean(ctx.get?.('llm') || ctx.llm),
      }),
    'health',
  );

  ctx.on('dispose', () => {
    disposeEngine();
    setDshContext(null);
  });

  logInfo(ctx, `Agent Group Chat 路由已挂载：${PREFIX}/*`);
}
