/**
 * [layer: core] 虚拟本地渠道抽象层（2026-12-13 Q12 路线 A：为未来 App 内独立聊天铺设统一底座）。
 *
 * - 放行 `app:<id>` / `local:<id>` 会话键（如 `app:owner`、`app:gateway`），与 QQ `group:*`/`private:*` 并列；
 * - 允许 Orchestrator / SendQueue 将本地会话出站消息投递至注册的虚拟 Sink（直返或 SSE 推送），
 *   100% 复用完整人设、心情引擎、记忆库、知识库、工具/MCP/插件与运行看板，零双套对话引擎分裂。
 */
import { EventEmitter } from 'node:events';

const APP_CHAT_KEY_RE = /^(?:app|local):[A-Za-z0-9_-]{1,64}$/;
const QQ_CHAT_KEY_RE = /^(?:group|private):\d+$/;

export function isAppChatKey(chatKey) {
  return APP_CHAT_KEY_RE.test(String(chatKey || ''));
}

export function isQqChatKey(chatKey) {
  return QQ_CHAT_KEY_RE.test(String(chatKey || ''));
}

export function isSupportedChatKey(chatKey) {
  return isQqChatKey(chatKey) || isAppChatKey(chatKey);
}

export class ChannelTransportRegistry extends EventEmitter {
  #sinks = new Map();

  register(prefix, sink) {
    if (!prefix || typeof sink !== 'function') {
      throw new TypeError('ChannelTransportRegistry.register requires (prefix, sinkFn)');
    }
    this.#sinks.set(String(prefix), sink);
    return () => {
      if (this.#sinks.get(String(prefix)) === sink) this.#sinks.delete(String(prefix));
    };
  }

  hasSink(chatKey) {
    const prefix = String(chatKey || '').split(':')[0];
    return this.#sinks.has(prefix);
  }

  async deliver(chatKey, payload = {}) {
    const key = String(chatKey || '');
    const prefix = key.split(':')[0];
    const sink = this.#sinks.get(prefix);
    const msgId = `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    const envelope = {
      chatKey: key,
      message_id: msgId,
      at: Date.now(),
      ...payload
    };
    this.emit('deliver', envelope);
    if (typeof sink === 'function') {
      const res = await sink(envelope);
      return res && typeof res === 'object' ? { message_id: msgId, ...res } : { message_id: msgId };
    }
    return { message_id: msgId, deliveredLocally: true };
  }
}

export const defaultChannelTransport = new ChannelTransportRegistry();
