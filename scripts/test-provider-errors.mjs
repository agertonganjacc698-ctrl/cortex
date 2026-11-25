import assert from 'node:assert/strict';
import test from 'node:test';
import { formatProviderFailure } from '../src/lib/providerFailure.ts';

test('provider risk rejection displays a localized status and only its request ID', () => {
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const input = '400: {"message":"Content Exists Risk (request_id: ' + id
    + ')","type":"invalid_request_error","detail":"private test fixture"}';
  const status = formatProviderFailure(input);
  assert.match(status, /模型服务.*拒绝/);
  assert.ok(status.includes(id));
  assert.doesNotMatch(status, /private test fixture|invalid_request_error/);
});

test('TLS connection reset tells the user to check the connection and preserves other errors', () => {
  assert.match(
    formatProviderFailure('Client network socket disconnected before secure TLS connection was established (ECONNRESET)'),
    /网络连接中断.*工具结果会保留/
  );
  assert.equal(formatProviderFailure('unexpected response format'), 'unexpected response format');
});
