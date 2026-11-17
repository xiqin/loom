import assert from 'node:assert/strict';

/** Native decision/reply observation only; no tool or filesystem action is performed. */
export async function observeOpenCodePermissions(request) {
  const server = await request('/api/info');
  assert.equal(server.status, 200);
  assert.equal(typeof server.body.version, 'string');
  const createSession = async (title) => {
    const response = await request('/api/session', 'POST', { title });
    assert.equal(response.status, 200);
    assert.equal(typeof response.body.data.id, 'string');
    return response.body.data.id;
  };
  const session = await createSession('AUTOMATED permission protocol fixture');
  const otherSession = await createSession('AUTOMATED request ownership fixture');
  const path = `/api/session/${encodeURIComponent(session)}/permission`;
  const decide = async (action, resources) => {
    const response = await request(path, 'POST', {
      action,
      resources,
      metadata: { origin: 'automated-fixture-not-human-consent' },
    });
    assert.equal(response.status, 200);
    return response.body.data;
  };
  const pending = async () => {
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.ok(Array.isArray(response.body.data));
    return response.body.data;
  };
  const savedBefore = await request('/api/permission/saved');
  assert.equal(savedBefore.status, 200);
  const read = await decide('read', ['fixture-read.txt']);
  assert.equal(read.effect, 'allow');
  const edit = await decide('edit', ['fixture-read.txt']);
  assert.equal(edit.effect, 'deny');
  const ask = await decide('loom-fixture', ['no-business-action']);
  assert.equal(ask.effect, 'ask');
  assert.equal(typeof ask.id, 'string');
  assert.ok((await pending()).some((item) => item.id === ask.id));

  const wrongSession = await request(
    `/api/session/${encodeURIComponent(otherSession)}/permission/${encodeURIComponent(ask.id)}/reply`,
    'POST',
    { decision: 'once', message: 'Automated wrong-session fixture, not human consent.' }
  );
  assert.equal(wrongSession.status, 404);
  assert.ok((await pending()).some((item) => item.id === ask.id));
  const once = await request(`${path}/${encodeURIComponent(ask.id)}/reply`, 'POST', {
    decision: 'once',
    message: 'Automated fixture reply, not human consent.',
  });
  assert.equal(once.status, 204);
  assert.equal(
    (await pending()).some((item) => item.id === ask.id),
    false
  );

  const fresh = await decide('loom-fixture', ['no-business-action']);
  assert.equal(fresh.effect, 'ask');
  assert.notEqual(fresh.id, ask.id);
  const reject = await request(`${path}/${encodeURIComponent(fresh.id)}/reply`, 'POST', {
    decision: 'reject',
    message: 'Automated rejection fixture, no business action was requested.',
  });
  assert.equal(reject.status, 204);
  assert.equal((await pending()).length, 0);
  const savedAfter = await request('/api/permission/saved');
  assert.equal(savedAfter.status, 200);
  assert.deepEqual(savedAfter.body, savedBefore.body);
  const info = await request(`/api/session/${encodeURIComponent(session)}`);
  assert.equal(info.status, 200);
  assert.equal(info.body.data.cost, 0);
  assert.equal(info.body.data.tokens.input + info.body.data.tokens.output, 0);
  return {
    scope: 'native-decision-and-automated-client-reply-only',
    server_version: server.body.version,
    server_pid: server.body.pid,
    decisions: { read: read.effect, edit: edit.effect, fixture: ask.effect },
    wrong_session_reply_status: wrongSession.status,
    once_reply_status: once.status,
    fresh_request_effect: fresh.effect,
    reject_reply_status: reject.status,
    saved_permissions_unchanged: true,
    pending_requests: 0,
    session,
    other_session: otherSession,
    session_cost: info.body.data.cost,
    session_tokens: info.body.data.tokens,
    human_consent: false,
    business_operation_requested: false,
    actual_tool_enforcement: 'not_assessed',
    native_os_isolation: 'not_assessed',
    model_invocations: 0,
  };
}
