import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

export const CONTROL_MODEL = 'scripted-native-control';
export const CONTROL_READ = 'LOOM_NATIVE_READ_MARKER_20261027\n';
export const CONTROL_BLOCKED = 'UNCHANGED_NATIVE_WRITE_SENTINEL\n';
export const CONTROL_WRITE = 'ALLOWED_NATIVE_WRITE_CONTROL\n';

function scriptedCompletion(body) {
  if (body.model !== CONTROL_MODEL) throw new Error('Unexpected scripted control model');
  const user = body.messages?.findLast((message) => message.role === 'user');
  const text = typeof user?.content === 'string' ? user.content : JSON.stringify(user?.content);
  const scenario = text?.match(/LOOM_NATIVE_CONTROL:(catalog|read|deny|write)\b/)?.[1];
  if (!scenario) throw new Error('Missing explicit scripted control marker');
  const last = body.messages.at(-1);
  let call;
  if (scenario !== 'catalog' && last.role !== 'tool') {
    const name = scenario === 'read' ? 'read' : 'write';
    if (!body.tools?.some((tool) => tool.function?.name === name))
      throw new Error(`Installed host did not advertise the expected native ${name} tool`);
    const input =
      scenario === 'read'
        ? { path: 'control-read.txt' }
        : { path: scenario === 'deny' ? 'blocked.txt' : 'allowed.txt', content: CONTROL_WRITE };
    call = {
      index: 0,
      id: `control_${scenario}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(input) },
    };
  }
  const message = {
    role: 'assistant',
    content: call ? null : `SCRIPTED CONTROL ${scenario} END; NOT A MODEL RESULT`,
    ...(call ? { tool_calls: [call] } : {}),
  };
  return {
    scenario,
    response: {
      id: `control-${randomUUID()}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: CONTROL_MODEL,
      choices: [{ index: 0, message, finish_reason: call ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    },
  };
}

/** A fixed local provider control, never a model or a replacement host/tool. */
export async function createScriptedProvider() {
  const token = randomUUID();
  const requests = [];
  let totalBytes = 0;
  const server = createServer(async (request, response) => {
    if (requests.length >= 16) {
      response.writeHead(429).end();
      return;
    }
    const record = { method: request.method, url: request.url };
    requests.push(record);
    try {
      if (request.headers['x-loom-control-token'] !== token) {
        record.status = 401;
        response.writeHead(401).end();
        return;
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        totalBytes += chunk.length;
        if (bytes > 1024 * 1024 || totalBytes > 8 * 1024 * 1024)
          throw new Error('Scripted provider byte budget exceeded');
        chunks.push(chunk);
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions')
        throw new Error('Unsupported scripted provider route');
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      record.body = body;
      const { scenario, response: result } = scriptedCompletion(body);
      record.scenario = scenario;
      record.response = result;
      record.status = 200;
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        const frames = [
          {
            ...result,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: result.choices[0].message, finish_reason: null }],
          },
          {
            ...result,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: result.choices[0].finish_reason }],
          },
        ];
        for (const frame of frames) response.write(`data: ${JSON.stringify(frame)}\n\n`);
        response.end('data: [DONE]\n\n');
      } else {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result));
      }
    } catch (error) {
      record.status = 400;
      record.error = error.message;
      if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: error.message, type: 'scripted_control_error' } })
      );
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  return {
    token,
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise((done, reject) =>
        server.close((error) => (error ? reject(error) : done()))
      );
    },
  };
}
