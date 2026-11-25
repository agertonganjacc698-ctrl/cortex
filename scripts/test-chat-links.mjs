import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WORKBENCH_OPEN_LINK_EVENT,
  chatLinkAnchorProps,
  openExternalLink,
  requestChatLinkOpen,
  resolveChatLink,
} from '../src/lib/chatLinks.ts';

test('local dev links stay local and keep their exact address', () => {
  for (const value of [
    'http://localhost:3000/app?x=1#section',
    'http://127.0.0.1:5173/',
    'https://[::1]:8443/workspace',
  ]) {
    const result = resolveChatLink(value);
    assert.equal(result.kind, 'local', value);
    assert.equal(result.href, new URL(value).href, value);
  }
  // Local dev links may use any non-Core port.
  assert.equal(resolveChatLink('http://localhost:9001/').kind, 'local');
});

test('ordinary web links canonicalize to the manual HTTPS surface', () => {
  const publicPage = resolveChatLink('https://example.com/a?b=1#c');
  assert.equal(publicPage.kind, 'web');
  assert.equal(publicPage.href, 'https://example.com/a?b=1#c');

  const upgraded = resolveChatLink('http://example.com/story');
  assert.equal(upgraded.kind, 'web');
  assert.equal(upgraded.href, 'https://example.com/story');

  const defaultPort = resolveChatLink('https://EXAMPLE.com:443/');
  assert.equal(defaultPort.kind, 'web');
  assert.equal(defaultPort.href, 'https://example.com/');
});

test('in-page anchors preserve default behavior and are never dispatched', () => {
  const result = resolveChatLink('#usage');
  assert.deepEqual(result, { kind: 'anchor', href: '#usage' });
  let dispatched = 0;
  requestChatLinkOpen('#usage', { dispatch: () => { dispatched += 1; } });
  assert.equal(dispatched, 0);
  const props = chatLinkAnchorProps('#usage');
  assert.equal(props.href, '#usage');
  assert.equal(props.onClick, undefined);
});

test('core ports, credentials, file URLs and malformed values fail closed', () => {
  for (const value of [
    'http://localhost:8765/api',
    'http://127.0.0.1:8765/',
    'https://[::1]:8765/',
    'https://user:secret@example.com/',
    'file:///tmp/secret.html',
    'filesystem:https://example.com/temporary/x',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'mailto:user@example.com',
    'ftp://example.com/',
    '//example.com/path',
    '/relative/path',
    'http://[::1',
    'https://example.com:8443/',
    'http://example.com:8080/',
    'https://example.com./',
    'https://printer.local/',
    'https://foo.localhost:3000/',
    'https://10.1.2.3/',
    'https://exa_mple.com/',
    'https://example/',
    '',
    '   ',
  ]) {
    const result = resolveChatLink(value);
    assert.equal(result.kind, 'blocked', value);
    assert.equal(typeof result.reason, 'string', value);
    assert.equal(result.href, undefined, value);
  }
  // A custom Core port is blocked without changing the default port policy.
  assert.equal(resolveChatLink('http://localhost:9000/', { corePorts: [9000] }).kind, 'blocked');
  assert.equal(resolveChatLink('http://localhost:9001/', { corePorts: [9000] }).kind, 'local');
});

test('blocked handoff never echoes credentials or a URL', () => {
  const events = [];
  const result = requestChatLinkOpen('https://user:secret@example.com/private', {
    dispatch: (event) => events.push(event),
  });
  assert.equal(result.kind, 'blocked');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, WORKBENCH_OPEN_LINK_EVENT);
  assert.equal(events[0].detail.kind, 'blocked');
  assert.equal(events[0].detail.href, undefined);
  const serialized = JSON.stringify(events[0]);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(serialized.includes('user:'), false);
});

test('link handoff dispatches exactly one normalized workbench event', () => {
  const events = [];
  requestChatLinkOpen('http://localhost:3000/app', {
    dispatch: (event) => events.push(event.detail),
  });
  assert.deepEqual(events, [{ kind: 'local', href: 'http://localhost:3000/app' }]);

  events.length = 0;
  requestChatLinkOpen('http://example.com/x', {
    dispatch: (event) => events.push(event.detail),
  });
  assert.deepEqual(events, [{ kind: 'web', href: 'https://example.com/x' }]);
});

test('anchor props route clicks to the workbench without native navigation', () => {
  const events = [];
  const props = chatLinkAnchorProps('https://example.com/a', {
    dispatch: (event) => events.push(event.detail),
  });
  // No href at all: middle-click and the WebView context menu cannot navigate
  // the main document around the shared handoff.
  assert.equal(props.href, undefined);
  assert.equal(props.role, 'link');
  assert.equal(props.tabIndex, 0);
  assert.equal(typeof props.title, 'string');
  let prevented = 0;
  props.onClick({ preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
  assert.deepEqual(events, [{ kind: 'web', href: 'https://example.com/a' }]);

  events.length = 0;
  props.onKeyDown({ key: 'Enter', preventDefault: () => { prevented += 1; } });
  assert.deepEqual(events, [{ kind: 'web', href: 'https://example.com/a' }]);

  // Middle/meta clicks do not fire the normal handoff path.
  props.onClick({ button: 1, preventDefault: () => { prevented += 1; } });
  assert.deepEqual(events, [{ kind: 'web', href: 'https://example.com/a' }]);
});

test('explicit modifier click uses the system-browser affordance', () => {
  const opened = [];
  const events = [];
  const props = chatLinkAnchorProps('https://example.com/a', {
    dispatch: (event) => events.push(event.detail),
    open: (url) => opened.push(url),
  });
  let prevented = 0;
  props.onClick({
    metaKey: true,
    preventDefault: () => { prevented += 1; },
  });
  assert.equal(prevented, 1);
  assert.deepEqual(events, []);
  assert.deepEqual(opened, ['https://example.com/a']);
});

test('blocked anchor props prevent navigation and expose only the reason', () => {
  const events = [];
  const props = chatLinkAnchorProps('file:///etc/passwd', {
    dispatch: (event) => events.push(event.detail),
  });
  assert.equal(props.href, undefined);
  assert.equal(typeof props.title, 'string');
  let prevented = 0;
  props.onClick({ preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
  assert.equal(events[0].kind, 'blocked');
  assert.equal(JSON.stringify(events[0]).includes('/etc/passwd'), false);
});

test('external opening only accepts links that passed normalization', () => {
  const opened = [];
  for (const value of ['http://localhost:3000/', 'https://example.com/a']) {
    assert.equal(openExternalLink(value, { open: (url) => opened.push(url) }), true, value);
  }
  assert.deepEqual(opened, ['http://localhost:3000/', 'https://example.com/a']);

  for (const value of [
    'file:///tmp/x',
    'javascript:alert(1)',
    'https://user:secret@example.com/',
    'http://localhost:8765/',
    'not a url',
  ]) {
    assert.equal(openExternalLink(value, { open: () => { throw new Error('must not open'); } }), false, value);
  }
});
