import React, { useRef, useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useChatStore } from '../../store/useChatStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import type { Message } from '../../types';
import { cortexEngine } from '../../lib/cortexEngine';
import { ToolCallGroup } from './ToolCallGroup';
import { ThinkingBlock } from './ThinkingBlock';
import { StartPage } from './StartPage';

// Code block with Copy button
const CodeBlock: React.FC<{ language?: string; value: string }> = ({ language, value }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="my-3 rounded-xl overflow-hidden border border-slate-200 bg-white shadow-xs">
      <div className="px-3.5 py-1.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-mono text-slate-600">
        <span className="uppercase text-[11px] font-semibold text-slate-600">
          {language || 'code'}
        </span>
        <button
          onClick={handleCopy}
          className="flex items-center gap-1 text-[11px] hover:text-blue-600 transition-colors py-0.5 px-2 rounded hover:bg-slate-200/50 cursor-pointer"
        >
          <span className="material-symbols-outlined text-[14px]">
            {copied ? 'check' : 'content_copy'}
          </span>
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <div className="p-3.5 bg-slate-900 text-slate-100 font-mono text-xs leading-relaxed overflow-x-auto select-text">
        <pre>
          <code>{value}</code>
        </pre>
      </div>
    </div>
  );
};

const EMPTY_MESSAGES: Message[] = [];

export const ChatContainer: React.FC = () => {
  // Derive messages from the active session. A store-level `messages` getter
  // is copied by value on every setState and never updates React.
  const messages = useChatStore(
    (s) =>
      s.sessions.find((session) => session.id === s.activeSessionId)?.messages ??
      EMPTY_MESSAGES
  );
  const isStreaming = useChatStore((s) => s.isStreaming);
  const containerRef = useRef<HTMLDivElement>(null);
  const [showPermissionBanner, setShowPermissionBanner] = useState(true);

  const editUserMessage = (message: Message) => {
    if (isStreaming) return;
    useChatStore.getState().truncateMessagesFrom(message.id);
    useChatStore.getState().setDraftPrompt(message.content);
  };

  const regenerate = (message: Message) => {
    if (isStreaming) return;
    const index = messages.findIndex((item) => item.id === message.id);
    const userMessage = messages
      .slice(0, index)
      .reverse()
      .find((item) => item.role === 'user');
    if (!userMessage) return;
    useChatStore.getState().truncateMessagesFrom(message.id);
    cortexEngine.sendPrompt(
      userMessage.content,
      [],
      useSettingsStore.getState().reasoningLevel ?? 1,
      { reuseUserMessage: true }
    );
  };

  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [messages]);

  const hasUserMessages = messages.some((m) => m.role === 'user');

  if (!hasUserMessages) {
    return (
      <div
        ref={containerRef}
        className="flex-1 overflow-y-auto pb-44 flex flex-col no-scrollbar select-text bg-transparent"
      >
        <StartPage />
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className="flex-1 overflow-y-auto pb-44 flex flex-col no-scrollbar select-text bg-transparent"
    >
      {/* Symmetrically aligned with max-w-3xl mx-auto px-4 */}
      <div className="w-full max-w-3xl mx-auto px-4 pt-6 flex flex-col gap-6">
        {messages.map((msg, idx) => {
          const isUser = msg.role === 'user';

          if (isUser) {
            return (
              <div key={msg.id} className="flex flex-col items-end self-end max-w-[80%] ml-auto gap-1.5 ios-message-spring">
                <div className="bg-[#f4f4f4] rounded-2xl px-4 py-2.5 text-slate-800 text-sm leading-relaxed border border-slate-200/60 shadow-xs">
                  <p className="whitespace-pre-wrap">{msg.content}</p>
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {msg.attachments.map((attachment) => (
                        <span
                          key={attachment.id}
                          className="inline-flex items-center gap-1 rounded-lg bg-white/80 border border-slate-200 px-2 py-0.5 text-[10px] text-slate-600"
                        >
                          <span className="material-symbols-outlined text-[12px] text-blue-500">
                            {attachment.type?.startsWith('image') ? 'image' : 'description'}
                          </span>
                          <span className="max-w-[160px] truncate">{attachment.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Action icons below user message */}
                <div className="flex items-center gap-1.5 text-slate-400 text-xs px-1">
                  <button
                    onClick={() => navigator.clipboard.writeText(msg.content)}
                    className="hover:text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                    title="复制"
                  >
                    <span className="material-symbols-outlined text-[15px]">content_copy</span>
                  </button>
                  <button
                    onClick={() => editUserMessage(msg)}
                    disabled={isStreaming}
                    className="hover:text-slate-700 transition-colors cursor-pointer disabled:opacity-30 ios-spring-press-subtle"
                    title="编辑并重新发送"
                  >
                    <span className="material-symbols-outlined text-[15px]">edit</span>
                  </button>
                </div>
              </div>
            );
          }

          return (
            <div key={msg.id} className="flex flex-col gap-3 w-full text-slate-800 text-sm leading-relaxed ios-message-spring">
              {/* Thinking block if present */}
              {msg.thinking && msg.thinking.content && (
                <ThinkingBlock
                  content={msg.thinking.content}
                  isFinished={msg.thinking.isFinished}
                  durationMs={msg.thinking.durationMs}
                />
              )}

              {/* Real Agent Activity Timeline */}
              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <ToolCallGroup toolCalls={msg.toolCalls} isStreaming={isStreaming} />
              )}

              {/* Markdown Content */}
              {msg.content && (
                <div className="prose prose-slate prose-sm max-w-none text-slate-800 leading-relaxed">
                  <ReactMarkdown
                    remarkPlugins={[remarkGfm]}
                    components={{
                      code({ node, className, children, ...props }) {
                        const match = /language-(\w+)/.exec(className || '');
                        const codeString = String(children).replace(/\n$/, '');
                        const isInline = !match && !codeString.includes('\n');

                        if (isInline) {
                          return (
                            <code
                              className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-800 font-mono text-xs border border-slate-200"
                              {...props}
                            >
                              {children}
                            </code>
                          );
                        }

                        return (
                          <CodeBlock
                            language={match ? match[1] : undefined}
                            value={codeString}
                          />
                        );
                      },
                    }}
                  >
                    {msg.content}
                  </ReactMarkdown>
                </div>
              )}

              {msg.content && !isStreaming && (
                <div className="flex items-center gap-1.5 text-slate-400 text-xs -mt-1">
                  <button
                    onClick={() => navigator.clipboard.writeText(msg.content)}
                    className="hover:text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
                    title="复制回复"
                  >
                    <span className="material-symbols-outlined text-[15px]">content_copy</span>
                  </button>
                  <button
                    onClick={() => regenerate(msg)}
                    className="hover:text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle flex items-center gap-0.5"
                    title="重新生成"
                  >
                    <span className="material-symbols-outlined text-[15px]">refresh</span>
                    <span className="text-[10px]">重新生成</span>
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {/* Permission Banner (Matching ChatGPT Work bottom banner) */}
        {showPermissionBanner && (
          <div className="mt-2 p-3.5 rounded-2xl border border-amber-200/70 bg-amber-50/50 backdrop-blur-md flex items-start justify-between gap-3 text-xs text-slate-600 shadow-xs">
            <div className="flex items-start gap-2.5">
              <span className="material-symbols-outlined text-[18px] mt-0.5 text-amber-500">shield</span>
              <div>
                <span className="font-semibold text-slate-800 block">工具权限已接入 Cortex 引擎</span>
                <span className="text-[11px] text-slate-500 leading-relaxed block mt-0.5">
                  选择「请求批准」时，每次工具调用都会先弹出确认框；「智能批准」只拦截高风险操作；「完全访问」不拦截。
                </span>
              </div>
            </div>
            <button
              onClick={() => setShowPermissionBanner(false)}
              className="px-2.5 py-1 rounded-lg hover:bg-white/60 text-slate-500 hover:text-slate-800 transition-colors shrink-0 text-xs cursor-pointer"
            >
              不再显示
            </button>
          </div>
        )}

        {/* End of messages */}
      </div>
    </div>
  );
};

export default ChatContainer;
