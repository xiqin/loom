import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { benchmarkHash } from '../../src/core/benchmark-corpus.js';
import { benchmarkInventory } from '../../src/core/benchmark-workspace.js';
import { inspectDesktopTranscript } from '../../src/core/benchmark-transcript.js';
import { desktopTranscript } from '../helpers/desktop-transcript.js';

const roots = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'loom-transcript-'));
  roots.push(root);
  const specDir = join(root, 'specs', 'feature');
  mkdirSync(join(specDir, 'evidence'), { recursive: true });
  const file = join(specDir, 'evidence', 'desktop.jsonl');
  writeFileSync(file, desktopTranscript());
  return {
    root,
    specDir,
    file,
    options: {
      projectRoot: root,
      specDir: 'specs/feature',
      transcriptFile: 'evidence/desktop.jsonl',
      model: 'control-model',
      provider: 'control-provider',
    },
  };
}
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('bounded read-only Desktop transcript inspection', () => {
  it('keeps a retrying interrupted stream nonpassing while preserving bounded diagnostics', () => {
    const p = fixture();
    const rows = desktopTranscript().trim().split('\n').map(JSON.parse);
    rows.pop();
    rows.push({
      direction: 'receive',
      message: {
        method: 'error',
        params: {
          threadId: 'control-thread',
          turnId: 'control-turn',
          willRetry: true,
          error: {
            message: 'PRIVATE_CONTROL_PROVIDER',
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
          },
        },
      },
    });
    writeFileSync(p.file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const before = benchmarkInventory(p.root);
    expect(inspectDesktopTranscript(p.options)).toMatchObject({
      ok: false,
      host_started: false,
      genuine_model_calls_requested: 0,
      evidence: {
        native_completion: false,
        usage: null,
        errors: ['Desktop terminal completion is missing'],
        diagnostics: { runtime_retry_notifications: 1, transport_disconnects: 1 },
      },
    });
    expect(JSON.stringify(inspectDesktopTranscript(p.options))).not.toContain('PRIVATE_CONTROL');
    expect(benchmarkInventory(p.root)).toEqual(before);
  });

  it('binds original bytes, returns only detached evidence and leaves the filesystem unchanged', () => {
    const p = fixture(),
      before = benchmarkInventory(p.root);
    const result = inspectDesktopTranscript(p.options);
    expect(result).toMatchObject({
      ok: true,
      assessment_scope: 'detached-local-desktop-transcript-inspection',
      source: { file: 'evidence/desktop.jsonl', sha256: benchmarkHash(readFileSync(p.file)) },
      host_started: false,
      genuine_model_calls_requested: 0,
      campaign_attached: false,
      evidence: {
        status: 'observed',
        tools_observed: 0,
        items_observed: 2,
        task_verdict: 'not_assessed',
        authenticated: false,
        provider_model_authenticated: false,
        protected_execution: 'not_attested',
        usage: { total: { inputTokens: 5, outputTokens: 2 }, invoice_cost_usd: null },
      },
    });
    expect(result.evidence.transcript_sha256).toBe(result.source.sha256);
    expect(JSON.stringify(result)).not.toContain('PRIVATE_CONTROL');
    expect(inspectDesktopTranscript(p.options)).toEqual(result);
    expect(benchmarkInventory(p.root)).toEqual(before);
    expect(existsSync(join(p.root, '.loom'))).toBe(false);
  });

  it.each(['model', 'provider'])('refuses mismatched %s without rewriting the input', (field) => {
    const p = fixture(),
      before = benchmarkInventory(p.root);
    expect(inspectDesktopTranscript({ ...p.options, [field]: 'other' })).toMatchObject({
      ok: false,
      evidence: { native_completion: false },
      host_started: false,
    });
    expect(benchmarkInventory(p.root)).toEqual(before);
  });

  it.each(['transcriptFile', 'model', 'provider'])(
    'requires a nonempty %s before reading files',
    (field) => {
      const p = fixture();
      for (const value of [undefined, null, '', ' ', 1])
        expect(() => inspectDesktopTranscript({ ...p.options, [field]: value })).toThrow(
          /requires/
        );
    }
  );

  it.each([
    '../outside.jsonl',
    '/outside.jsonl',
    'C:/outside.jsonl',
    'evidence\\desktop.jsonl',
    'evidence/../desktop.jsonl',
  ])('refuses noncanonical or escaping input %s', (transcriptFile) => {
    const p = fixture();
    expect(() => inspectDesktopTranscript({ ...p.options, transcriptFile })).toThrow();
  });

  it.each(['../outside', 'specs/feature/../other', 'somewhere/feature'])(
    'refuses invalid spec %s',
    (specDir) => {
      const p = fixture();
      expect(() => inspectDesktopTranscript({ ...p.options, specDir })).toThrow();
    }
  );

  it('refuses missing files and directories rather than interpreting them as empty evidence', () => {
    const p = fixture();
    expect(() =>
      inspectDesktopTranscript({ ...p.options, transcriptFile: 'missing.jsonl' })
    ).toThrow();
    expect(() => inspectDesktopTranscript({ ...p.options, transcriptFile: 'evidence' })).toThrow();
  });

  it('rejects a directory link in the input path without changing the target', () => {
    const p = fixture(),
      target = fixture();
    const link = join(p.specDir, 'linked');
    symlinkSync(
      join(target.specDir, 'evidence'),
      link,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    try {
      const before = benchmarkHash(readFileSync(target.file));
      expect(() =>
        inspectDesktopTranscript({ ...p.options, transcriptFile: 'linked/desktop.jsonl' })
      ).toThrow(/symlink/);
      expect(benchmarkHash(readFileSync(target.file))).toBe(before);
    } finally {
      rmSync(link);
    }
  });

  it('rejects a linked spec directory before following its transcript path', () => {
    const p = fixture(),
      target = fixture();
    const link = join(p.root, 'specs', 'linked');
    symlinkSync(target.specDir, link, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      expect(() => inspectDesktopTranscript({ ...p.options, specDir: 'specs/linked' })).toThrow(
        /symlink/
      );
    } finally {
      rmSync(link);
    }
  });

  it('accepts exactly two MiB with preserved trailing whitespace and rejects one byte more', () => {
    const p = fixture(),
      text = Buffer.from(desktopTranscript());
    const bytes = Buffer.concat([text, Buffer.alloc(2 * 1024 * 1024 - text.length, 32)]);
    writeFileSync(p.file, bytes);
    expect(inspectDesktopTranscript(p.options)).toMatchObject({
      ok: true,
      source: { sha256: benchmarkHash(bytes) },
    });
    writeFileSync(p.file, Buffer.concat([bytes, Buffer.from(' ')]));
    expect(() => inspectDesktopTranscript(p.options)).toThrow(/two-MiB/);
  });

  it.each([Buffer.from([0xff]), Buffer.from([0xc3]), Buffer.from([0xff, 0xfe, 0x7b, 0])])(
    'rejects invalid UTF-8 instead of replacing malformed bytes',
    (bytes) => {
      const p = fixture();
      writeFileSync(p.file, bytes);
      expect(() => inspectDesktopTranscript(p.options)).toThrow(/UTF-8/);
      expect(readFileSync(p.file)).toEqual(bytes);
    }
  );

  it.each([
    '',
    'PRIVATE_CONTROL_INVALID_JSON',
    desktopTranscript().trim().split('\n').slice(0, -1).join('\n'),
  ])(
    'retains an insufficient transcript as a nonpassing inspection without echoing raw text',
    (text) => {
      const p = fixture();
      writeFileSync(p.file, text);
      const result = inspectDesktopTranscript(p.options);
      expect(result).toMatchObject({
        ok: false,
        evidence: { status: 'unavailable', native_completion: false },
      });
      expect(result.source.sha256).toBe(benchmarkHash(text));
      expect(JSON.stringify(result)).not.toContain('PRIVATE_CONTROL');
    }
  );
});
