import { createServer, type Server } from 'node:http';
import { greetings } from './greetings/module.ts';
import { send, ValidationError, type Handler } from './http.ts';

/** Every module of the API, asked in turn. A new module is one more line here. */
const MODULES: Handler[] = [greetings()];

export function createApp(modules: Handler[] = MODULES): Server {
  return createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
    const route = { method: request.method ?? 'GET', parts: pathname.split('/').filter(Boolean), query: searchParams, request, response };
    answer(modules, route).catch((error: unknown) => {
      if (error instanceof ValidationError) send(response, 400, { error: error.message });
      else send(response, 500, { error: 'internal error' });
    });
  });
}

async function answer(modules: Handler[], route: Parameters<Handler>[0]): Promise<void> {
  if (route.method === 'GET' && route.parts.length === 1 && route.parts[0] === 'health') return send(route.response, 200, { status: 'ok' });
  for (const module of modules) if (await module(route)) return;
  send(route.response, 404, { error: 'not found' });
}
