import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectLocalOpenCodeActivity } from '../../src/core/benchmark-opencode-local-activity.js';

async function until(predicate) {
  const deadline = performance.now() + 7000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, 'Session metadata observation timed out');
    await delay(20);
  }
}

function sessionClient(options) {
  const { port, credentials, report, privateValues } = options;
  const sessions = new Map();
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;

  // Only these metadata operations are reachable; there is no prompt or arbitrary route API.
  async function request(operation, role, title) {
    const id = sessions.get(role);
    let method = 'GET';
    let path = '/api/session';
    let template = path;
    let body;
    let expected = 200;
    if (operation === 'create') {
      assert.equal(sessions.has(role), false);
      assert.ok(typeof title === 'string' && title.trim());
      method = 'POST';
      body = { title };
    } else {
      assert.ok(id);
      path += `/${encodeURIComponent(id)}`;
      template += '/:sessionID';
      if (operation === 'rename') {
        assert.ok(typeof title === 'string' && title.trim());
        method = 'PATCH';
        body = { title };
        expected = 204;
      } else if (operation === 'messages') {
        path += '/message';
        template += '/message';
      } else if (operation === 'remove') {
        method = 'DELETE';
        expected = 204;
      } else {
        assert.ok(['get', 'absent'].includes(operation));
        if (operation === 'absent') expected = 404;
      }
    }
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization, ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    report.requests.push({
      operation,
      role,
      method,
      route: template,
      status: response.status,
      response_bytes: bytes.length,
      response_sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    assert.equal(response.status, expected);
    if (operation === 'remove') report.sessions_deleted++;
    if (expected !== 200) return null;
    const value = JSON.parse(bytes.toString('utf8'));
    if (operation === 'create') {
      assert.ok(typeof value.data?.id === 'string' && /^ses_[A-Za-z0-9]+$/.test(value.data.id));
      const session = value.data.id;
      privateValues.push(session);
      sessions.set(role, session);
      report.sessions_created++;
      assert.equal(value.data.title, title);
    }
    return value.data;
  }

  return {
    sessions,
    request,
    async metadata(role, title) {
      const info = await request('get', role);
      assert.equal(info.id, sessions.get(role));
      assert.equal(info.title, title);
      const messages = await request('messages', role);
      assert.ok(Array.isArray(messages));
      assert.equal(messages.length, 0);
      return { identity_matches: true, title_matches: true, messages: messages.length };
    },
    async removeAll() {
      for (const role of [...sessions.keys()].reverse()) {
        await request('remove', role);
        await request('absent', role);
      }
      report.deletion_confirmed = report.sessions_created === report.sessions_deleted;
    },
  };
}

function quietMetadata(snapshot) {
  const value = snapshot.stream.observation;
  assert.equal(value.execution_status, 'not_observed');
  assert.equal(value.last_activity_at_ms, null);
  assert.equal(value.task_verdict, 'not_assessed');
  assert.deepEqual(value.event_counts, {});
  return { ignored: value.ignored_events, unsupported: value.unsupported_events };
}

/** Native API and public controller only; no model input is ever submitted. */
export async function runSessionMetadataSmoke(options) {
  const { port, credentials, report, runControl } = options;
  Object.assign(report, {
    requests: [],
    sessions_created: 0,
    sessions_deleted: 0,
    deletion_confirmed: false,
    completed: false,
  });
  const client = sessionClient(options);
  let foreign;
  let result;
  try {
    await client.request('create', 'target', 'LOOM metadata target');
    await client.request('create', 'foreign', 'LOOM metadata foreign');
    const targetID = client.sessions.get('target');
    const foreignID = client.sessions.get('foreign');
    assert.notEqual(targetID, foreignID);
    report.distinct_session_ids = true;
    report.initial_metadata = {
      target: await client.metadata('target', 'LOOM metadata target'),
      foreign: await client.metadata('foreign', 'LOOM metadata foreign'),
    };
    foreign = await connectLocalOpenCodeActivity({
      port,
      credentials,
      sessionId: foreignID,
      quietAfterMs: 100,
      timeoutMs: 20000,
    });
    await until(() => foreign.snapshot().stream.control_messages === 1);
    result = await runControl({
      sessionId: targetID,
      async whileRunning({ readActivity }) {
        const beforeTarget = quietMetadata(readActivity().observation);
        const beforeForeign = quietMetadata(foreign.snapshot());
        await client.request('rename', 'foreign', 'LOOM foreign renamed without inference');
        await until(() => {
          const target = quietMetadata(readActivity().observation);
          const other = quietMetadata(foreign.snapshot());
          return (
            target.ignored > beforeTarget.ignored && other.unsupported > beforeForeign.unsupported
          );
        });
        const afterForeignTarget = quietMetadata(readActivity().observation);
        const afterForeignOther = quietMetadata(foreign.snapshot());
        assert.equal(afterForeignTarget.unsupported, beforeTarget.unsupported);
        report.foreign_rename = {
          target_ignored_delta: afterForeignTarget.ignored - beforeTarget.ignored,
          target_unsupported_delta: afterForeignTarget.unsupported - beforeTarget.unsupported,
          foreign_unsupported_delta: afterForeignOther.unsupported - beforeForeign.unsupported,
        };
        await client.request('rename', 'target', 'LOOM target renamed without inference');
        await until(() => {
          const target = quietMetadata(readActivity().observation);
          const other = quietMetadata(foreign.snapshot());
          return (
            target.unsupported > afterForeignTarget.unsupported &&
            other.ignored > afterForeignOther.ignored
          );
        });
        const afterTarget = quietMetadata(readActivity().observation);
        const afterOther = quietMetadata(foreign.snapshot());
        assert.equal(afterOther.unsupported, afterForeignOther.unsupported);
        report.target_rename = {
          target_unsupported_delta: afterTarget.unsupported - afterForeignTarget.unsupported,
          foreign_ignored_delta: afterOther.ignored - afterForeignOther.ignored,
          foreign_unsupported_delta: afterOther.unsupported - afterForeignOther.unsupported,
        };
        report.final_metadata = {
          target: await client.metadata('target', 'LOOM target renamed without inference'),
          foreign: await client.metadata('foreign', 'LOOM foreign renamed without inference'),
        };
        report.inference_activity_not_claimed = true;
      },
    });
  } finally {
    try {
      if (foreign) {
        foreign.close();
        report.foreign_observation = await foreign.done;
        assert.equal(report.foreign_observation.cleanup_closed, true);
      }
    } finally {
      await client.removeAll();
    }
  }
  report.completed = true;
  return result;
}
