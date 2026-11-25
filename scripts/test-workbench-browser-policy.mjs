import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isLocalHostname,
  isPublicAddress,
  parsePublicConnectTarget,
  selectPublicDnsAddresses,
  validateLocalPage,
  validateManualPage,
  validatePublicPage,
} from '../server/workspace-browser.mjs';

test('local development policy stays narrow and core ports stay blocked', () => {
  assert.equal(
    validateLocalPage('http://localhost:3000/app', 8123).href,
    'http://localhost:3000/app'
  );
  assert.equal(validateLocalPage('https://127.0.0.1:8443/', 8123).protocol, 'https:');
  assert.equal(validateLocalPage('http://[::1]:3000/', 8123).hostname, '[::1]');
  assert.throws(() => validateLocalPage('http://localhost:8123/', 8123), /Cortex Core/);
  assert.throws(() => validateLocalPage('http://127.0.0.1:8765/', 8123), /Cortex Core/);
  assert.throws(() => validateLocalPage('http://localhost:8123/', '8123'), /Cortex Core/);
  assert.throws(() => validateLocalPage('https://example.com/', 8123), /本地开发页面/);
  assert.throws(() => validateLocalPage('http://user:pass@localhost:3000/', 8123), /本地开发页面/);
  assert.throws(() => validateLocalPage('file:///tmp/example.html', 8123), /本地开发页面/);
});

test('manual tabs retain local browsing and canonicalize public HTTPS', () => {
  const local = validateManualPage('http://localhost:5173/app?x=1', 8123);
  assert.equal(local.kind, 'local');
  assert.equal(local.url.origin, 'http://localhost:5173');
  assert.equal(validateManualPage('https://localhost:8443/', 8123).kind, 'local');

  const publicPage = validateManualPage('https://EXAMPLE.com:443/a?b=1#c', 8123);
  assert.equal(publicPage.kind, 'public');
  assert.equal(publicPage.url.protocol, 'https:');
  assert.equal(publicPage.url.hostname, 'example.com');
  assert.equal(publicPage.url.port, '');
  assert.equal(publicPage.url.pathname, '/a');
  assert.equal(publicPage.url.search, '?b=1');
  assert.equal(publicPage.url.hash, '#c');

  const upgraded = validateManualPage('http://example.com/story', 8123);
  assert.equal(upgraded.kind, 'public');
  assert.equal(upgraded.url.href, 'https://example.com/story');
  const explicitPort = validateManualPage('http://example.com:80/story', 8123);
  assert.equal(explicitPort.url.href, 'https://example.com/story');

  assert.throws(() => validateManualPage('http://localhost:8123/', 8123), /Cortex Core/);
});

test('public browsing rejects local, credentialed, malformed and non-canonical URLs', () => {
  for (const value of [
    'https://10.1.2.3/',
    'https://192.168.1.1/',
    'https://169.254.169.254/',
    'https://[fe80::1]/',
    'https://[fc00::1]/',
    'https://foo.localhost/',
    'https://printer.local/',
    'https://metadata.google.internal/',
    'https://example.com:8443/',
    'https://user:pass@example.com/',
    'https://exa_mple.com/',
    'https://example/',
    'https://example.com./',
    'http://example.com:8080/',
    'ftp://example.com/',
    'javascript:alert(1)',
  ]) {
    assert.throws(() => validateManualPage(value, 8123), undefined, value);
  }

  assert.throws(() => validatePublicPage(new URL('https://127.0.0.1/')), /本地|内网/);
  assert.throws(() => validatePublicPage(new URL('https://[::1]/')), /本地|内网/);
  assert.throws(() => validatePublicPage(new URL('http://example.com/')), /HTTPS/);
});

test('public address classification blocks private, loopback, link-local and mapped ranges', () => {
  for (const address of [
    '8.8.8.8',
    '1.1.1.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
  ]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '::ffff:192.168.1.1',
    '2001:db8::1',
    'ff02::1',
    '64:ff9b::7f00:1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('local host detection covers loopback, private ranges and special-use suffixes', () => {
  for (const name of [
    'localhost',
    'app.localhost',
    'printer.local',
    'svc.internal',
    'router.lan',
    'home.arpa',
    'nas.home.arpa',
    '127.0.0.1',
    '[::1]',
    '10.0.0.1',
    'fe80::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isLocalHostname(name), true, name);
  }
  for (const name of ['example.com', '8.8.8.8', '2606:4700:4700::1111']) {
    assert.equal(isLocalHostname(name), false, name);
  }
});

test('public CONNECT parser accepts only canonical public HTTPS authorities', () => {
  assert.deepEqual(parsePublicConnectTarget('example.com:443'), {
    hostname: 'example.com',
    port: 443,
  });
  assert.deepEqual(parsePublicConnectTarget('EXAMPLE.COM:443'), {
    hostname: 'example.com',
    port: 443,
  });
  assert.equal(
    parsePublicConnectTarget('[2606:4700:4700::1111]:443').hostname,
    '2606:4700:4700::1111'
  );

  for (const value of [
    'example.com:80',
    'example.com:444',
    'example.com',
    'user:pass@example.com:443',
    'example.com:443/path',
    'example.com:443?x',
    'localhost:443',
    '127.0.0.1:443',
    '10.0.0.1:443',
    '[::1]:443',
    'foo.localhost:443',
    'example.com.:443',
    'bad_host:443',
    '2001:db8::1:443',
    'example.com:0443',
  ]) {
    assert.throws(() => parsePublicConnectTarget(value), undefined, value);
  }
});

test('DNS answers are pinned only when every answer is public', () => {
  assert.deepEqual(
    selectPublicDnsAddresses([
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '8.8.8.8', family: 4 },
    ]),
    [
      { address: '8.8.8.8', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ]
  );
  assert.throws(
    () => selectPublicDnsAddresses([
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]),
    /非公网/
  );
  assert.throws(() => selectPublicDnsAddresses([]), /无法解析/);
  assert.throws(() => selectPublicDnsAddresses(['not-an-ip']), /无效/);
  assert.throws(
    () => selectPublicDnsAddresses([{ address: '::ffff:192.168.1.1', family: 6 }]),
    /非公网/
  );
});
