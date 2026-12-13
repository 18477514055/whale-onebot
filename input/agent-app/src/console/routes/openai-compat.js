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
  const { json, readBody, getConfig, dataDir, livingMemory, memory, sessions = null, moodEngine = null, log = () => {} } = deps;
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
    const reqMode = String(req.headers?.['x-whale-gateway-mode'] || body?.whale_mode || '').trim().toLowerCase();
    const gatewayMode = (reqMode === 'companion' || reqMode === 'work')
      ? reqMode
      : (cfg?.core?.gateway?.mode === 'companion' ? 'companion' : 'work');
    const assistantPrompt = await buildAssistantSystemPrompt({
      config: cfg,
      dataDir,
      livingMemory,
      memory,
      moodEngine,
      gatewayMode,
      userQuery
    });
    const finalMessages = injectAssistantMessages(messages, assistantPrompt);
    const isStream = body.stream === true;
    const modelName = String(cfg?.api?.model || body?.model || '');

    // Q11：将网关调用写入 SessionRegistry（platform='gateway'），让本体看板可查看思考链与 7 天费用
    let gwSession = null;
    try {
      if (sessions?.create) {
        gwSession = sessions.create({
          chatKey: 'app:gateway',
          platform: 'gateway',
          trigger: [{ text: userQuery.slice(0, 300) }],
          triggerSummary: `[网关·${gatewayMode === 'companion' ? '伴侣' : '工作'}] ${userQuery.slice(0, 80)}`,
          status: 'running'
        });
        gwSession.model = modelName;
        gwSession.systemPrompt = assistantPrompt.slice(0, 4000);
        gwSession.userPrompt = userQuery.slice(0, 2000);
        gwSession.promptChars = assistantPrompt.length + userQuery.length;
        gwSession.inputMessages = finalMessages.slice(-8);
      }
    } catch { gwSession = null; }

    const finishGatewaySession = ({ ok = true, reply = '', reasoning = '', usage = null, error = '' } = {}) => {
      if (!gwSession || !sessions?.finish) return;
      try {
        gwSession.rounds = 1;
        gwSession.messages = [
          { role: 'user', content: userQuery.slice(0, 2000) },
          { role: 'assistant', content: String(reply || '').slice(0, 8000), ...(reasoning ? { reasoning_content: String(reasoning).slice(0, 8000) } : {}) }
        ];
        if (reply) gwSession.sent = [{ type: 'text', text: String(reply).slice(0, 4000) }];
        if (usage && typeof usage === 'object') {
          const pTok = Number(usage.prompt_tokens ?? usage.promptTokens ?? 0) || 0;
          const cTok = Number(usage.completion_tokens ?? usage.completionTokens ?? 0) || 0;
          const tTok = Number(usage.total_tokens ?? usage.totalTokens ?? (pTok + cTok)) || 0;
          const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.cachedTokens ?? 0) || 0;
          gwSession.usage = { promptTokens: pTok, completionTokens: cTok, totalTokens: tTok, cachedTokens: cached, calls: 1 };
          if (tTok > 0 && typeof sessions.recordExternalUsage === 'function') {
            sessions.recordExternalUsage(gwSession.usage, { model: modelName, vendor: String(cfg?.api?.provider || '') });
          }
        }
        if (error) gwSession.error = String(error).slice(0, 400);
        gwSession.finishReason = ok ? 'stop' : 'error';
        sessions.finish(gwSession.id, ok ? 'done' : 'failed');
      } catch { /* 记账绝不阻断响应 */ }
    };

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
      finishGatewaySession({ ok: false, error: err?.message ?? err });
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
      finishGatewaySession({ ok: false, error: `Upstream HTTP ${upRes.status}: ${errText.slice(0, 200)}` });
      res.writeHead(upRes.status, { 'content-type': upRes.headers.get('content-type') || 'application/json; charset=utf-8' });
      return res.end(errText || JSON.stringify({ error: { message: `Upstream HTTP ${upRes.status}` } }));
    }

    if (!isStream) {
      try {
        const text = await upRes.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        const msgObj = parsed?.choices?.[0]?.message || {};
        const replyText = msgObj.content;
        const reasoningText = msgObj.reasoning_content || msgObj.reasoning || '';
        if (typeof replyText === 'string' && replyText.trim()) {
          captureWorkAssistantTurn({ config: cfg, livingMemory, userText: userQuery, assistantText: replyText });
        }
        finishGatewaySession({ ok: true, reply: replyText || '', reasoning: reasoningText, usage: parsed?.usage || null });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(text);
      } finally {
        cleanup();
        req.off('close', onClose);
      }
      return;
    }

    // 真实 SSE 逐块流式透传，同时旁路收集纯文本/思考链增量与 usage 用于记忆落盘和看板记账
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
    let collectedReasoning = '';
    let collectedUsage = null;
    let sseBuf = '';
    try {
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunkBuf = Buffer.from(value);
          res.write(chunkBuf);
          // 旁路解析 SSE data 行提取纯文本 content、思考链与 usage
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
              const d = obj?.choices?.[0]?.delta || {};
              if (typeof d.content === 'string') collectedText += d.content;
              if (typeof d.reasoning_content === 'string') collectedReasoning += d.reasoning_content;
              else if (typeof d.reasoning === 'string') collectedReasoning += d.reasoning;
              if (obj?.usage) collectedUsage = obj.usage;
            } catch { /* ignore partial/non-json */ }
          }
        }
      }
      if (!res.writableEnded) res.end();
      if (collectedText.trim()) {
        captureWorkAssistantTurn({ config: cfg, livingMemory, userText: userQuery, assistantText: collectedText });
      }
      finishGatewaySession({ ok: true, reply: collectedText, reasoning: collectedReasoning, usage: collectedUsage });
    } catch (err) {
      finishGatewaySession({ ok: false, reply: collectedText, reasoning: collectedReasoning, usage: collectedUsage, error: err?.message ?? err });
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
