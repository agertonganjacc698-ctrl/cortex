import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createImageService,
  ImageServiceError,
} from '../server/image-service.mjs';
import { createProfileRegistry } from '../server/profiles.mjs';

// A real 1x1 transparent PNG. The service distinguishes actual image bytes from
// arbitrary base64, so fixtures must carry a supported image signature.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8' +
    'z8BQDwAFgwJ/lK3Q6wAAAABJRU5ErkJggg==',
  'base64'
);

const GOOGLE_MODEL = 'gemini-2.5-flash-image';
const OPENAI_MODEL = 'gpt-image-1';
const GOOGLE_URL =
  'https://generativelanguage.googleapis.com/v1beta/models/' +
  `${GOOGLE_MODEL}:generateContent`;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-images-test-'));
  const registry = createProfileRegistry({ rootDir: root });
  const alpha = registry.create({ id: 'alpha' });
  const beta = registry.create({ id: 'beta' });
  const fallback = registry.resolve();
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, registry, alpha, beta, fallback };
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function googleEnvelope(bytes = PNG) {
  return {
    candidates: [
      {
        content: {
          parts: [
            { text: 'ignored preamble' },
            {
              inlineData: {
                mimeType: 'image/png',
                data: bytes.toString('base64'),
              },
            },
          ],
        },
      },
    ],
  };
}

function openaiEnvelope(bytes = PNG) {
  return {
    created: 1,
    data: [{ b64_json: bytes.toString('base64') }],
  };
}

function recordingFetch(handler) {
  const calls = [];
  async function fetchImpl(url, init) {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call, calls.length - 1);
  }
  return { calls, fetchImpl };
}

function unconfiguredService() {
  return createImageService({
    fetchImpl: async () => {
      throw new Error('fetch must not be called');
    },
  });
}

test('settings default empty and preserve/revoke keys independently', (t) => {
  const { alpha, beta } = setup(t);
  const service = unconfiguredService();

  assert.deepEqual(service.settings(alpha), {
    provider: '',
    model: '',
    hasKey: { google: false, openai: false },
  });
  assert.deepEqual(service.settings(beta), {
    provider: '',
    model: '',
    hasKey: { google: false, openai: false },
  });

  let current = service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'google-secret-1',
  });
  assert.deepEqual(current, {
    provider: 'google',
    model: GOOGLE_MODEL,
    hasKey: { google: true, openai: false },
  });

  const settingsFile = path.join(alpha.home, 'images', 'settings.json');
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(settingsFile, 'utf8'), /google-secret-1/);
  assert.doesNotMatch(JSON.stringify(current), /google-secret-1/);

  // Omitting apiKey keeps the selected provider's stored key.
  current = service.update(alpha, { provider: 'google', model: GOOGLE_MODEL });
  assert.equal(current.hasKey.google, true);

  current = service.update(alpha, {
    provider: 'openai',
    model: OPENAI_MODEL,
    apiKey: 'openai-secret-1',
  });
  assert.deepEqual(current.hasKey, { google: true, openai: true });

  current = service.update(alpha, { provider: 'openai', model: OPENAI_MODEL });
  assert.equal(current.hasKey.openai, true);

  // Null revokes only the selected provider's key.
  current = service.update(alpha, { provider: 'openai', apiKey: null });
  assert.deepEqual(current, {
    provider: 'openai',
    model: OPENAI_MODEL,
    hasKey: { google: true, openai: false },
  });

  // Disabling removes neither credential.
  current = service.update(alpha, { provider: '' });
  assert.deepEqual(current, {
    provider: '',
    model: '',
    hasKey: { google: true, openai: false },
  });

  const restarted = unconfiguredService();
  assert.deepEqual(restarted.settings(alpha), current);
  assert.deepEqual(restarted.settings(beta), {
    provider: '',
    model: '',
    hasKey: { google: false, openai: false },
  });
});

test('default profile keeps settings inside the default home at 0600', (t) => {
  const { root, fallback } = setup(t);
  const service = unconfiguredService();

  const current = service.update(fallback, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'default-secret',
  });
  assert.equal(current.provider, 'google');
  const settingsFile = path.join(root, 'images', 'settings.json');
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(settingsFile, 'utf8'), /default-secret/);
  assert.doesNotMatch(JSON.stringify(current), /default-secret/);
});

test('Google uses generateContent IMAGE output, aspect ratio, and inline reference', async (t) => {
  const { alpha } = setup(t);
  const { calls, fetchImpl } = recordingFetch(async () =>
    jsonResponse(googleEnvelope())
  );
  const service = createImageService({ fetchImpl });
  service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'google-secret-1',
  });

  const first = await service.generate(
    { profile: alpha, sessionId: 'conversation-1' },
    { prompt: '  a red fox  ', aspectRatio: '16:9' }
  );

  assert.deepEqual(Object.keys(first).sort(), [
    'createdAt',
    'id',
    'mimeType',
    'model',
    'prompt',
    'provider',
  ]);
  assert.equal(first.provider, 'google');
  assert.equal(first.model, GOOGLE_MODEL);
  assert.equal(first.mimeType, 'image/png');
  assert.equal(first.prompt, 'a red fox');
  assert.match(first.id, /^img-[a-f0-9]{32}$/);
  assert.ok(Number.isFinite(Date.parse(first.createdAt)));

  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.url, GOOGLE_URL);
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['x-goog-api-key'], 'google-secret-1');
  assert.ok(call.init.signal instanceof AbortSignal);
  assert.ok(!call.url.includes('google-secret-1'));

  const body = JSON.parse(call.init.body);
  assert.deepEqual(body.generationConfig.responseModalities, ['IMAGE']);
  assert.deepEqual(body.generationConfig.imageConfig, { aspectRatio: '16:9' });
  assert.deepEqual(body.contents[0].parts, [{ text: 'a red fox' }]);

  const stored = service.get(
    { profile: alpha, sessionId: 'conversation-1' },
    first.id
  );
  assert.ok(stored);
  assert.deepEqual(stored.meta, first);
  assert.deepEqual(stored.bytes, PNG);
  assert.deepEqual(
    service.list({ profile: alpha, sessionId: 'conversation-1' }),
    [first]
  );

  const second = await service.generate(
    { profile: alpha, sessionId: 'conversation-1' },
    {
      prompt: 'same fox, wider',
      aspectRatio: '1:1',
      referenceImageId: first.id,
    }
  );
  assert.equal(calls.length, 2);
  const referenceBody = JSON.parse(calls[1].init.body);
  const imagePart = referenceBody.contents[0].parts.find(
    (part) => part.inlineData
  );
  assert.ok(imagePart);
  assert.equal(imagePart.inlineData.mimeType, 'image/png');
  assert.deepEqual(
    Buffer.from(imagePart.inlineData.data, 'base64'),
    PNG
  );
  assert.deepEqual(referenceBody.generationConfig.imageConfig, {
    aspectRatio: '1:1',
  });

  const listed = service.list({
    profile: alpha,
    sessionId: 'conversation-1',
  });
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, second.id);
  assert.equal(listed[1].id, first.id);

  // A fresh service instance reads the same persisted bytes and metadata.
  const restarted = createImageService({ fetchImpl });
  assert.deepEqual(
    restarted.list({ profile: alpha, sessionId: 'conversation-1' }),
    listed
  );
  assert.deepEqual(
    restarted.get({ profile: alpha, sessionId: 'conversation-1' }, first.id)
      .bytes,
    PNG
  );
});

test('Google accepts official snake_case inline_data response fields', async (t) => {
  const { alpha } = setup(t);
  const service = createImageService({
    fetchImpl: async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  inline_data: {
                    mime_type: 'image/png',
                    data: PNG.toString('base64'),
                  },
                },
              ],
            },
          },
        ],
      }),
  });
  service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'google-secret-1',
  });

  const meta = await service.generate(
    { profile: alpha, sessionId: 'snake-case' },
    { prompt: 'snake case' }
  );
  assert.equal(meta.mimeType, 'image/png');
  assert.deepEqual(
    service.get({ profile: alpha, sessionId: 'snake-case' }, meta.id).bytes,
    PNG
  );
});

test('OpenAI maps aspect ratios and switches to multipart edits with a reference', async (t) => {
  const { alpha } = setup(t);
  const { calls, fetchImpl } = recordingFetch(async (call) =>
    jsonResponse(openaiEnvelope())
  );
  const service = createImageService({ fetchImpl });
  service.update(alpha, {
    provider: 'openai',
    model: OPENAI_MODEL,
    apiKey: 'openai-secret-1',
  });

  const first = await service.generate(
    { profile: alpha, sessionId: 'openai-chat' },
    { prompt: 'a lighthouse', aspectRatio: '16:9' }
  );
  assert.equal(first.provider, 'openai');
  assert.equal(first.model, OPENAI_MODEL);

  assert.equal(calls.length, 1);
  const generation = calls[0];
  assert.equal(
    generation.url,
    'https://api.openai.com/v1/images/generations'
  );
  assert.equal(generation.init.method, 'POST');
  assert.equal(
    generation.init.headers.authorization,
    'Bearer openai-secret-1'
  );
  assert.equal(generation.init.headers['content-type'], 'application/json');
  assert.ok(!generation.url.includes('openai-secret-1'));
  const generationBody = JSON.parse(generation.init.body);
  assert.equal(generationBody.model, OPENAI_MODEL);
  assert.equal(generationBody.prompt, 'a lighthouse');
  assert.equal(generationBody.n, 1);
  assert.equal(generationBody.size, '1536x1024');
  assert.equal('response_format' in generationBody, false);

  const second = await service.generate(
    { profile: alpha, sessionId: 'openai-chat' },
    {
      prompt: 'make it dusk',
      aspectRatio: '9:16',
      referenceImageId: first.id,
    }
  );

  assert.equal(calls.length, 2);
  const edit = calls[1];
  assert.equal(edit.url, 'https://api.openai.com/v1/images/edits');
  assert.equal(edit.init.headers.authorization, 'Bearer openai-secret-1');
  assert.equal(edit.init.headers['content-type'], undefined);
  assert.ok(edit.init.body instanceof FormData);
  assert.equal(edit.init.body.get('model'), OPENAI_MODEL);
  assert.equal(edit.init.body.get('prompt'), 'make it dusk');
  assert.equal(edit.init.body.get('n'), '1');
  assert.equal(edit.init.body.get('size'), '1024x1536');
  const file = edit.init.body.get('image');
  assert.ok(file instanceof Blob);
  assert.equal(file.type, 'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);

  assert.deepEqual(
    service.get({ profile: alpha, sessionId: 'openai-chat' }, second.id).bytes,
    PNG
  );
});

test('OpenAI aspect-ratio size mapping covers every supported ratio', async (t) => {
  const { alpha } = setup(t);
  const { calls, fetchImpl } = recordingFetch(async () =>
    jsonResponse(openaiEnvelope())
  );
  const service = createImageService({ fetchImpl });
  service.update(alpha, {
    provider: 'openai',
    model: OPENAI_MODEL,
    apiKey: 'openai-secret-1',
  });

  const expected = new Map([
    ['1:1', '1024x1024'],
    ['3:2', '1536x1024'],
    ['2:3', '1024x1536'],
    ['16:9', '1536x1024'],
    ['9:16', '1024x1536'],
  ]);
  let index = 0;
  for (const [aspectRatio, size] of expected) {
    await service.generate(
      { profile: alpha, sessionId: 'sizes' },
      { prompt: `ratio ${aspectRatio}`, aspectRatio }
    );
    assert.equal(JSON.parse(calls[index].init.body).size, size);
    index += 1;
  }
});

test('profiles and conversations isolate settings, bytes, and references', async (t) => {
  const { alpha, beta } = setup(t);
  let fetchCount = 0;
  const service = createImageService({
    fetchImpl: async () => {
      fetchCount += 1;
      return jsonResponse(googleEnvelope());
    },
  });
  service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'alpha-secret',
  });
  service.update(beta, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'beta-secret',
  });

  const image = await service.generate(
    { profile: alpha, sessionId: 'chat-a' },
    { prompt: 'alpha image' }
  );
  assert.equal(fetchCount, 1);

  assert.deepEqual(service.list({ profile: alpha, sessionId: 'chat-b' }), []);
  assert.equal(
    service.get({ profile: alpha, sessionId: 'chat-b' }, image.id),
    null
  );
  assert.equal(
    service.get({ profile: beta, sessionId: 'chat-a' }, image.id),
    null
  );
  assert.deepEqual(service.list({ profile: beta, sessionId: 'chat-a' }), []);

  const before = fetchCount;
  await assert.rejects(
    service.generate(
      { profile: alpha, sessionId: 'chat-b' },
      { prompt: 'reference', referenceImageId: image.id }
    ),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.code, 'IMAGE_REFERENCE_NOT_FOUND');
      return true;
    }
  );
  await assert.rejects(
    service.generate(
      { profile: beta, sessionId: 'chat-a' },
      { prompt: 'reference', referenceImageId: image.id }
    ),
    (error) => {
      assert.equal(error.status, 404);
      return true;
    }
  );
  assert.equal(fetchCount, before);

  const alphaFiles = fs.readdirSync(alpha.home, { recursive: true });
  assert.ok(
    alphaFiles.some((name) => String(name).includes(image.id)),
    'image should live under the owning profile home'
  );
  const betaFiles = fs.readdirSync(beta.home, { recursive: true });
  assert.ok(
    !betaFiles.some((name) => String(name).includes(image.id)),
    'image must not appear under another profile home'
  );

  assert.equal(service.settings(alpha).hasKey.google, true);
  assert.equal(service.settings(beta).hasKey.google, true);
  assert.notEqual(alpha.home, beta.home);
});

test('provider failures expose integer status but redact secrets and bodies', async (t) => {
  const { alpha } = setup(t);
  const secret = 'sk-live-top-secret';
  const upstreamBody = `upstream body with ${secret} and response bytes`;

  const httpFailure = createImageService({
    fetchImpl: async () => new Response(upstreamBody, { status: 401 }),
  });
  httpFailure.update(alpha, {
    provider: 'openai',
    model: OPENAI_MODEL,
    apiKey: secret,
  });
  await assert.rejects(
    httpFailure.generate(
      { profile: alpha, sessionId: 'redact-http' },
      { prompt: 'x' }
    ),
    (error) => {
      assert.ok(error instanceof ImageServiceError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 'IMAGE_PROVIDER_HTTP');
      assert.ok(!error.message.includes(secret));
      assert.ok(!error.message.includes('upstream body'));
      return true;
    }
  );
  assert.doesNotMatch(JSON.stringify(httpFailure.settings(alpha)), /sk-live/);

  const networkFailure = createImageService({
    fetchImpl: async () => {
      throw new Error(`network exploded with ${secret}`);
    },
  });
  networkFailure.update(alpha, {
    provider: 'openai',
    model: OPENAI_MODEL,
    apiKey: secret,
  });
  await assert.rejects(
    networkFailure.generate(
      { profile: alpha, sessionId: 'redact-network' },
      { prompt: 'x' }
    ),
    (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, 'IMAGE_PROVIDER_UNAVAILABLE');
      assert.ok(!error.message.includes(secret));
      return true;
    }
  );

  const malformedFailure = createImageService({
    fetchImpl: async () =>
      new Response(`not json ${secret}`, { status: 200 }),
  });
  malformedFailure.update(alpha, {
    provider: 'openai',
    model: OPENAI_MODEL,
    apiKey: secret,
  });
  await assert.rejects(
    malformedFailure.generate(
      { profile: alpha, sessionId: 'redact-malformed' },
      { prompt: 'x' }
    ),
    (error) => {
      assert.equal(error.status, 502);
      assert.equal(error.code, 'IMAGE_PROVIDER_RESPONSE');
      assert.ok(!error.message.includes(secret));
      return true;
    }
  );

  assert.deepEqual(
    networkFailure.list({ profile: alpha, sessionId: 'redact-network' }),
    []
  );
  assert.deepEqual(
    malformedFailure.list({
      profile: alpha,
      sessionId: 'redact-malformed',
    }),
    []
  );
});

test('malformed and non-image responses fail closed without persisted files', async (t) => {
  const { alpha } = setup(t);
  const session = 'malformed-session';

  async function expectFailure(fetchImpl, provider, message) {
    const service = createImageService({ fetchImpl });
    service.update(alpha, {
      provider,
      model: provider === 'google' ? GOOGLE_MODEL : OPENAI_MODEL,
      apiKey: provider === 'google' ? 'g-key' : 'o-key',
    });
    await assert.rejects(
      service.generate({ profile: alpha, sessionId: session }, { prompt: 'x' }),
      (error) => {
        assert.equal(error.status, 502);
        assert.equal(error.code, 'IMAGE_PROVIDER_RESPONSE');
        return true;
      },
      message
    );
    assert.deepEqual(service.list({ profile: alpha, sessionId: session }), []);
    assert.equal(
      fs.existsSync(path.join(alpha.home, 'images', 'sessions', session)),
      false,
      'failed responses must not create a session directory'
    );
  }

  await expectFailure(
    async () =>
      jsonResponse({
        candidates: [{ content: { parts: [{ text: 'no image here' }] } }],
      }),
    'google',
    'Google response without an image'
  );

  await expectFailure(
    async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                { inlineData: { mimeType: 'image/png', data: '!!!!' } },
              ],
            },
          },
        ],
      }),
    'google',
    'invalid base64'
  );

  await expectFailure(
    async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'image/png',
                    data: Buffer.from('plain text').toString('base64'),
                  },
                },
              ],
            },
          },
        ],
      }),
    'google',
    'base64 that is not an image'
  );

  await expectFailure(
    async () =>
      jsonResponse({
        data: [{ url: 'https://example.invalid/image.png' }],
      }),
    'openai',
    'OpenAI response with only a URL'
  );

  await expectFailure(
    async () => new Response('{ not json', { status: 200 }),
    'openai',
    'invalid JSON'
  );
});

test('input validation rejects unsafe paths, models, prompts, and ratios before fetch', async (t) => {
  const { alpha } = setup(t);
  const { calls, fetchImpl } = recordingFetch(async () =>
    jsonResponse(googleEnvelope())
  );
  const service = createImageService({ fetchImpl });
  service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'g-key',
  });

  assert.throws(
    () =>
      service.update(alpha, {
        provider: 'google',
        model: '../escape',
        apiKey: 'g-key',
      }),
    (error) => error.status === 400
  );
  assert.throws(
    () =>
      service.update(alpha, {
        provider: 'google',
        model: 'x'.repeat(101),
      }),
    (error) => error.status === 400
  );
  assert.throws(
    () => service.update(alpha, { provider: 'other', model: 'x' }),
    (error) => error.status === 400
  );
  assert.throws(
    () => service.update(alpha, { provider: 'google', apiKey: '' }),
    (error) => error.status === 400
  );
  assert.throws(() => service.settings({}), (error) => error.status === 400);

  const context = { profile: alpha, sessionId: 'validation' };
  await assert.rejects(
    service.generate(context, { prompt: '' }),
    (error) => error.status === 400
  );
  await assert.rejects(
    service.generate(context, { prompt: '   ' }),
    (error) => error.status === 400
  );
  await assert.rejects(
    service.generate(context, { prompt: 'x'.repeat(4001) }),
    (error) => error.status === 400
  );
  await assert.rejects(
    service.generate(context, { prompt: 'x', aspectRatio: '4:3' }),
    (error) => error.status === 400
  );
  await assert.rejects(
    service.generate(context, {
      prompt: 'x',
      referenceImageId: '../escape',
    }),
    (error) => error.status === 400
  );
  await assert.rejects(
    service.generate(
      { profile: alpha, sessionId: '../escape' },
      { prompt: 'x' }
    ),
    (error) => error.status === 400
  );
  await assert.rejects(
    service.generate(context, { prompt: 'x' }, { signal: {} }),
    (error) => error.status === 400
  );
  assert.equal(calls.length, 0);

  assert.equal(service.get(context, '../escape'), null);
  assert.throws(
    () => service.list({ profile: alpha, sessionId: '../escape' }),
    (error) => error.status === 400
  );

  assert.deepEqual(service.settings(alpha), {
    provider: 'google',
    model: GOOGLE_MODEL,
    hasKey: { google: true, openai: false },
  });
});

test('oversized image output is rejected without persistence', async (t) => {
  const { alpha } = setup(t);
  const oversized = Buffer.concat([
    PNG.subarray(0, 8),
    Buffer.alloc(8 * 1024 * 1024 + 1 - 8),
  ]);
  const service = createImageService({
    fetchImpl: async () => jsonResponse(googleEnvelope(oversized)),
  });
  service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'g-key',
  });

  await assert.rejects(
    service.generate(
      { profile: alpha, sessionId: 'oversized' },
      { prompt: 'too big' }
    ),
    (error) => {
      assert.equal(error.code, 'IMAGE_OUTPUT_TOO_LARGE');
      assert.equal(error.status, 502);
      return true;
    }
  );
  assert.deepEqual(service.list({ profile: alpha, sessionId: 'oversized' }), []);
});

test('connect timeout and caller aborts are enforced', async (t) => {
  const { alpha } = setup(t);
  const neverSettles = () => new Promise(() => {});

  const timed = createImageService({
    fetchImpl: neverSettles,
    timeoutMs: 25,
  });
  timed.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'g-key',
  });
  await assert.rejects(
    timed.generate({ profile: alpha, sessionId: 'timeout' }, { prompt: 'x' }),
    (error) => {
      assert.equal(error.code, 'IMAGE_PROVIDER_TIMEOUT');
      assert.equal(error.status, 504);
      return true;
    }
  );

  const hanging = (url, init) =>
    new Promise((resolve, reject) => {
      init.signal.addEventListener(
        'abort',
        () => reject(new Error('provider aborted')),
        { once: true }
      );
    });
  const controller = new AbortController();
  controller.abort();
  const aborted = createImageService({
    fetchImpl: hanging,
    timeoutMs: 1000,
  });
  await assert.rejects(
    aborted.generate(
      { profile: alpha, sessionId: 'abort' },
      { prompt: 'x' },
      { signal: controller.signal }
    ),
    (error) => {
      assert.equal(error.code, 'IMAGE_REQUEST_ABORTED');
      assert.equal(error.status, 499);
      return true;
    }
  );
});

test('named-profile storage refuses symlinked roots (profile-scope reuse)', (t) => {
  const { alpha } = setup(t);
  const outside = fs.mkdtempSync(
    path.join(os.tmpdir(), 'cortex-images-outside-')
  );
  t.after(() => {
    fs.rmSync(outside, { recursive: true, force: true });
  });
  fs.symlinkSync(outside, path.join(alpha.home, 'images'), 'dir');

  const service = unconfiguredService();
  assert.throws(
    () =>
      service.update(alpha, {
        provider: 'google',
        model: GOOGLE_MODEL,
        apiKey: 'g-key',
      }),
    (error) => error.code === 'PROFILE_WRITE_SYMLINK'
  );
  assert.equal(fs.existsSync(path.join(outside, 'settings.json')), false);
});

test('generated bytes and metadata are private and atomically published', async (t) => {
  const { alpha } = setup(t);
  const service = createImageService({
    fetchImpl: async () => jsonResponse(googleEnvelope()),
  });
  service.update(alpha, {
    provider: 'google',
    model: GOOGLE_MODEL,
    apiKey: 'g-key',
  });

  const meta = await service.generate(
    { profile: alpha, sessionId: 'private' },
    { prompt: 'private image' }
  );
  const dir = path.join(alpha.home, 'images', 'sessions', 'private');
  const entries = fs.readdirSync(dir).sort();
  assert.deepEqual(entries, [`${meta.id}.json`, `${meta.id}.png`].sort());
  for (const name of entries) {
    assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600);
    assert.equal(name.includes('.tmp-'), false);
  }
});
