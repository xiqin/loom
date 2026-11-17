// Local single-turn protocol data, not a host or model observation.
export function desktopTranscript() {
  const model = 'control-model',
    modelProvider = 'control-provider';
  const thread = { id: 'control-thread', model, modelProvider, turns: [] };
  const turn = { id: 'control-turn', status: 'inProgress', error: null, items: [] };
  const input = [{ type: 'text', text: 'PRIVATE_CONTROL_REQUEST' }];
  const scope = { threadId: thread.id, turnId: turn.id };
  const user = { id: 'user', type: 'userMessage', content: input };
  const agent = { id: 'agent', type: 'agentMessage', text: 'PRIVATE_CONTROL_REPLY' };
  const counts = {
    totalTokens: 7,
    inputTokens: 5,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 2,
    reasoningOutputTokens: 1,
  };
  const rows = [];
  const send = (message) => rows.push({ direction: 'send', message });
  const receive = (message) => rows.push({ direction: 'receive', message });
  const event = (method, params) => receive({ method, params });
  send({ id: 1, method: 'initialize', params: {} });
  receive({ id: 1, result: { userAgent: 'local-test-protocol' } });
  send({ method: 'initialized', params: {} });
  send({ id: 2, method: 'thread/start', params: { model, modelProvider } });
  receive({ id: 2, result: { model, modelProvider, thread } });
  event('thread/started', { thread });
  send({ id: 3, method: 'turn/start', params: { ...scope, model, input } });
  receive({ id: 3, result: { turn } });
  event('turn/started', { ...scope, turn });
  event('item/started', { ...scope, item: user });
  event('item/completed', { ...scope, item: user });
  event('item/started', { ...scope, item: { ...agent, text: '' } });
  event('item/completed', { ...scope, item: agent });
  event('thread/tokenUsage/updated', { ...scope, tokenUsage: { total: counts, last: counts } });
  event('turn/completed', { ...scope, turn: { ...turn, status: 'completed', items: [agent] } });
  return rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
}
