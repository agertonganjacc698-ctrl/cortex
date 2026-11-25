// These messages are presented once and handled as terminal failures. A dropped
// transport cannot tell us whether Core already executed tools for the prompt.
export function formatProviderFailure(message: string): string {
  if (/\bcontent[\s_-]+exists[\s_-]+risk\b/i.test(message)) {
    const requestId = message.match(/\brequest_id\s*:\s*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![0-9a-z-])/i)?.[1];
    return '模型服务因内容风险拒绝了本次请求，可检查输入和附件后继续。'
      + (requestId ? `请求 ID \u0060${requestId}\u0060` : '');
  }

  if (/\b(?:ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET)\b|socket (?:hang up|disconnected)|TLS (?:handshake|connection)/i.test(message)) {
    return '与模型服务的网络连接中断。已接收的回复和工具结果会保留，请检查网络后继续。';
  }

  return message;
}
