// 机器人核心内嵌 OpenAI 兼容模型提供商路由（供桌面端本地网关代理调用，Q14 / Q15 / Q16）
//
// 端点：
// - GET  /api/openai/v1/models
// - POST /api/openai/v1/chat/completions（真实 SSE 流式 + 非流式 + tools/tool_calls 原样透传）

import { chatCompletionGateway } from '../../llm/llm.js';
import {
  buildAssistantSystemPrompt,
  extractLatestUserQuery,
  injectAssistantMessages,
  captureWorkAssistantTurn
} from '../../core/provider-bridge.js';

export function registerOpenAiCompatRoutes(router, deps = {}) {
  const { json, readBody, getConfig, dataDir, livingMemory, memory, log = () => {} } = deps;
  if (!router || !json || !readBody || !getConfig) {
    throw new Error('registerOpenAiCompatRoutes 依赖不完整');
  }

  router.add('GET', '/api/openai/v1/models', async (_req, res) => {
    const cfg = getConfig() || {};
    const botName = String(cfg?.persona?.botName || 'whale-bot');
    const id = `whale/${process.env.WHALE_BOT_ID || 'default'}`;
    return json(res, 200, {
      object: 'list',
      data: [{
        id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: 'whale-onebot',
        display_name: botName,
        upstream_model: String(cfg?.api?.model || '')
      }]
    });
  });

  router.add('POST', '/api/openai/v1/chat/completions', async (req, res) => {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: { message: `请求体解析失败: ${err.message}`, type: 'invalid_request_error' } });
    }
    const messages = Array.isArray(body?.messages) ? body.messages : null;
    if (!messages || !messages.length) {
      return json(res, 400, { error: { message: 'messages 必须是非空数组', type: 'invalid_request_error' } });
    }

    const cfg = getConfig() || {};
    const userQuery = extractLatestUserQuery(messages);
    const assistantPrompt = await buildAssistantSystemPrompt({
      config: cfg,
      dataDir,
      livingMemory,
      memory,
      userQuery
    });
    const finalMessages = injectAssistantMessages(messages, assistantPrompt);
    const isStream = body.stream === true;

    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) ac.abort(new Error('Client closed connection'));
    };
    req.on('close', onClose);

    let upstream;
    try {
      upstream = await chatCompletionGateway({
        messages: finalMessages,
        tools: body.tools,
        toolChoice: body.tool_choice,
        responseFormat: body.response_format,
        temperature: body.temperature,
        maxTokens: body.max_tokens ?? body.max_completion_tokens,
        topP: body.top_p,
        stop: body.stop,
        stream: isStream,
        streamOptions: body.stream_options,
        signal: ac.signal
      });
    } catch (err) {
      req.off('close', onClose);
      log('[openai-gateway] 上游请求失败:', err?.message ?? err);
      return json(res, 502, {
        error: { message: String(err?.message ?? err), type: 'upstream_error' }
      });
    }

    const { res: upRes, cleanup } = upstream;
    if (!upRes.ok) {
      const errText = await upRes.text().catch(() => '');
      cleanup();
      req.off('close', onClose);
      res.writeHead(upRes.status, { 'content-type': upRes.headers.get('content-type') || 'application/json; charset=utf-8' });
      return res.end(errText || JSON.stringify({ error: { message: `Upstream HTTP ${upRes.status}` } }));
    }

    if (!isStream) {
      try {
        const text = await upRes.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        const replyText = parsed?.choices?.[0]?.message?.content;
        if (typeof replyText === 'string' && replyText.trim()) {
          captureWorkAssistantTurn({ config: cfg, livingMemory, userText: userQuery, assistantText: replyText });
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(text);
      } finally {
        cleanup();
        req.off('close', onClose);
      }
      return;
    }

    // 真实 SSE 逐块流式透传，同时旁路收集纯文本增量用于工作分区记忆落盘
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });
    res.flushHeaders?.();

    const reader = upRes.body?.getReader?.();
    const decoder = new TextDecoder();
    let collectedText = '';
    let sseBuf = '';
    try {
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunkBuf = Buffer.from(value);
          res.write(chunkBuf);
          // 旁路解析 SSE data 行提取纯文本 content
          sseBuf += decoder.decode(chunkBuf, { stream: true });
          const lines = sseBuf.split('\n');
          sseBuf = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const obj = JSON.parse(payload);
              const delta = obj?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string') collectedText += delta;
            } catch { /* ignore partial/non-json */ }
          }
        }
      }
      if (!res.writableEnded) res.end();
      if (collectedText.trim()) {
        captureWorkAssistantTurn({ config: cfg, livingMemory, userText: userQuery, assistantText: collectedText });
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        log('[openai-gateway] SSE 流式传输中断:', err?.message ?? err);
      }
      if (!res.writableEnded) res.end();
    } finally {
      try { await reader?.cancel?.(); } catch {}
      cleanup();
      req.off('close', onClose);
    }
  });
}
