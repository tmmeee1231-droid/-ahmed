'use strict';

const http = require('http');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT || 10000);
const MAX_CLIENTS_PER_ROOM = 2;
const rooms = new Map();

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

const ALLOWED_ORIGINS = new Set([
  'https://tmmeee1231-droid.github.io',
  // Capacitor Android WebView origins used by the installed MANW app.
  'https://localhost',
  'http://localhost',
  'capacitor://localhost'
]);
const requestCounts = new Map();

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'Content-Type');
    res.setHeader('access-control-max-age', '86400');
  }
}

async function readJson(req, maxBytes = 24 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('request_too_large'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
}

const server = http.createServer(async (req, res) => {
  applyCors(req, res);

  if (req.url === '/api/chat' && req.method === 'OPTIONS') {
    if (!ALLOWED_ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'origin_not_allowed' });
    res.writeHead(204);
    return res.end();
  }

  if (req.url === '/api/chat' && req.method === 'POST') {
    if (!ALLOWED_ORIGINS.has(req.headers.origin)) return json(res, 403, { error: 'origin_not_allowed' });

    const now = Date.now();
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
    const recent = (requestCounts.get(ip) || []).filter(t => now - t < 60000);
    if (recent.length >= 120) return json(res, 429, { error: 'rate_limit_exceeded', message: 'حاول مرة أخرى بعد دقيقة.' });
    recent.push(now);
    requestCounts.set(ip, recent);

    try {
      const payload = await readJson(req);
      if (!Array.isArray(payload.contents)) {
        return json(res, 400, { error: 'invalid_request', message: 'بيانات المحادثة غير صحيحة.' });
      }

      const messages = [];
      const systemText = payload.systemInstruction?.parts?.map(part => part.text || '').join('\n').trim();
      if (systemText) messages.push({ role: 'system', content: systemText });
      let hasImages = false;
      let imageCount = 0;
      for (const item of payload.contents.slice(-20)) {
        const role = item.role === 'model' ? 'assistant' : 'user';
        const parts = Array.isArray(item.parts) ? item.parts : [];
        const content = [];
        for (const part of parts) {
          if (typeof part.text === 'string' && part.text.trim()) content.push({ type: 'text', text: part.text });
          const imageData = part.inlineData || part.inline_data;
          if (imageData) {
            const mimeType = imageData.mimeType || imageData.mime_type || 'image/jpeg';
            const data = imageData.data;
            if (!/^image\/(jpeg|png|webp|gif)$/.test(mimeType) || typeof data !== 'string') {
              return json(res, 400, { error: 'invalid_image', message: 'صيغة الصورة غير مدعومة.' });
            }
            if (data.length > 8 * 1024 * 1024) return json(res, 413, { error: 'image_too_large', message: 'حجم الصورة كبير. قلل حجمها وحاول مرة أخرى.' });
            hasImages = true;
            imageCount++;
            content.push({ type: 'image_url', image_url: { url: 'data:' + mimeType + ';base64,' + data } });
          }
        }
        if (content.length) messages.push({ role, content: content.length === 1 && content[0].type === 'text' ? content[0].text : content });
      }
      // Keep vision traffic on its dedicated provider key so image batches
      // do not consume the text-chat key's rate-limit bucket.
      const apiKey = hasImages
        ? (process.env.GROQ_VISION_API_KEY || process.env.GROQ_API_KEY)
        : process.env.GROQ_API_KEY;
      if (!apiKey) {
        return json(res, 503, { error: 'provider_not_configured', message: hasImages
          ? 'الخادم يحتاج مفتاح Groq Vision لتحليل الصور.'
          : 'الخادم لم يتم ربطه بمفتاح Groq بعد.' });
      }

      const imageParts = hasImages ? (messages.findLast(message => message.role === 'user')?.content || []).filter(part => part.type === 'image_url') : [];
      const baseMessages = hasImages ? messages.slice(0, -1) : messages;
      const lastUser = hasImages ? messages[messages.length - 1] : null;
      const textParts = hasImages && Array.isArray(lastUser.content) ? lastUser.content.filter(part => part.type === 'text') : [];
      const batches = hasImages ? imageParts.map(image => [image]) : [null];
      const answers = [];
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];
        const batchMessages = hasImages
          ? [...baseMessages, { role: 'user', content: [...textParts, ...batch] }]
          : messages;
        let upstream;
        let resultText = '';
        for (let attempt = 0; attempt < 4; attempt++) {
          upstream = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
            body: JSON.stringify({
              model: hasImages ? 'qwen/qwen3.8-27b' : 'openai/gpt-oss-120b',
              messages: batchMessages,
              temperature: 0.7,
              max_completion_tokens: 1024
            }),
            signal: AbortSignal.timeout(180000)
          });
          resultText = await upstream.text();
          if (upstream.ok) break;
          let retryPayload = {};
          try { retryPayload = JSON.parse(resultText); } catch {}
          const providerCode = String(retryPayload.error?.code || retryPayload.error?.type || '').toLowerCase();
          const providerMessage = String(retryPayload.error?.message || retryPayload.message || '').toLowerCase();
          const permanentQuota = /insufficient_quota|billing|daily.?limit|quota.?exceeded/.test(providerCode + ' ' + providerMessage);
          const canRetry = (upstream.status === 429 || upstream.status >= 500) && !permanentQuota && attempt < 3;
          if (!canRetry) break;
          const retryHeader = Number(upstream.headers.get('retry-after'));
          const waitMs = Number.isFinite(retryHeader) && retryHeader > 0
            ? Math.min(30000, retryHeader * 1000)
            : [2500, 6000, 12000][attempt];
          await new Promise(resolve => setTimeout(resolve, waitMs));
        }
        // If Groq is rate-limited or unavailable, try OpenRouter as a secondary provider.
        if (!upstream.ok && process.env.OPENROUTER_API_KEY &&
            (upstream.status === 429 || upstream.status >= 500)) {
          const groqStatus = upstream.status;
          const fallback = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ' + process.env.OPENROUTER_API_KEY,
              'HTTP-Referer': 'https://tmmeee1231-droid.github.io/MANW/',
              'X-Title': 'MANW Assistant'
            },
            body: JSON.stringify({
              model: 'openrouter/free',
              messages: batchMessages,
              temperature: 0.7,
              max_tokens: 1024
            }),
            signal: AbortSignal.timeout(180000)
          });
          const fallbackText = await fallback.text();
          if (fallback.ok) {
            upstream = fallback;
            resultText = fallbackText;
          } else {
            console.error('OpenRouter fallback failed:', fallback.status, fallbackText.slice(0, 500));
            // Preserve the original Groq status for a useful client error.
            upstream = { ...fallback, status: groqStatus, ok: false };
            resultText = fallbackText;
          }
        }
        if (!upstream.ok) {
          let providerError = {};
          try { providerError = JSON.parse(resultText); } catch {}
          const detail = providerError.error?.message || providerError.message || providerError.error?.code || 'provider_request_failed';
          const message = upstream.status === 429
            ? 'وصل النموذج إلى حد الاستخدام المؤقت أو عليه ضغط. انتظر دقيقة ثم جرّب مرة أخرى.'
            : upstream.status === 413
              ? 'حجم الصور أو الطلب أكبر من الحد المسموح. قلّل عدد الصور وحاول مرة أخرى.'
              : 'تعذر على مزوّد الذكاء الاصطناعي معالجة الطلب: ' + String(detail).slice(0, 220);
          return json(res, upstream.status, {
            error: String(providerError.error?.code || providerError.error?.type || 'provider_error'),
            message,
            retryable: upstream.status === 429 || upstream.status >= 500,
            partialAnswers: answers,
            completedImages: answers.length,
            totalImages: imageCount
          });
        }
        let result;
        try { result = JSON.parse(resultText); } catch { return json(res, 502, { error: 'invalid_provider_response', message: 'رد النموذج غير مفهوم.' }); }
        const answer = result.choices?.[0]?.message?.content?.trim();
        if (!answer) return json(res, 502, { error: 'empty_provider_response', message: 'النموذج لم يرجع نتيجة للصور.' });
        answers.push(answer);
        if (hasImages && i < batches.length - 1) {
          await new Promise(resolve => setTimeout(resolve, 900));
        }
      }
      if (!hasImages) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answers[0] } }] }));
      }
      const combined = 'تم تحليل ' + imageCount + ' صورة، كل صورة بشكل مستقل.\n\n' +
        answers.map((answer, i) => 'نتيجة الصورة ' + (i + 1) + ':\n' + answer).join('\n\n');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: combined } }] }));
    } catch (error) {
      return json(res, error.status || (error.name === 'TimeoutError' ? 504 : 500), {
        error: error.message || 'proxy_error',
        message: error.name === 'TimeoutError' ? 'انتهت مهلة الاتصال بالنموذج. جربي مرة أخرى.' : 'تعذر معالجة الطلب على الخادم.'
      });
    }
  }

  if (req.url === '/health' && req.method === 'GET') {
    return json(res, 200, {
      ok: true,
      service: 'vanta-signaling',
      time: new Date().toISOString()
    });
  }

  if (req.url === '/' && req.method === 'GET') {
    return json(res, 200, {
      service: 'VANTA Remote signaling',
      websocket: '/ws',
      health: '/health'
    });
  }

  return json(res, 404, { error: 'not_found' });
});

const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: 64 * 1024
});

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function leave(ws) {
  if (!ws.roomCode) return;

  const room = rooms.get(ws.roomCode);
  if (room) {
    room.delete(ws);
    for (const peer of room) send(peer, { type: 'peer_left' });
    if (room.size === 0) rooms.delete(ws.roomCode);
  }

  ws.roomCode = null;
}

function validCode(code) {
  return typeof code === 'string' && /^[A-Z0-9]{6}$/.test(code);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  send(ws, { type: 'connected', protocol: 1 });

  ws.on('message', (raw) => {
    let msg;

    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', code: 'bad_json' });
    }

    if (!msg || typeof msg.type !== 'string') {
      return send(ws, { type: 'error', code: 'bad_message' });
    }

    if (msg.type === 'join') {
      if (ws.roomCode) leave(ws);

      const code = String(msg.code || '').toUpperCase();
      if (!validCode(code)) {
        return send(ws, { type: 'error', code: 'invalid_pair_code' });
      }

      let room = rooms.get(code);
      if (!room) {
        room = new Set();
        rooms.set(code, room);
      }

      if (room.size >= MAX_CLIENTS_PER_ROOM) {
        return send(ws, { type: 'error', code: 'room_full' });
      }

      room.add(ws);
      ws.roomCode = code;
      send(ws, { type: 'joined', peers: room.size });

      if (room.size === 2) {
        for (const peer of room) send(peer, { type: 'peer_ready' });
      }
      return;
    }

    if (msg.type === 'leave') {
      leave(ws);
      return send(ws, { type: 'left' });
    }

    const allowed = new Set(['offer', 'answer', 'ice', 'session_end']);
    if (!allowed.has(msg.type)) {
      return send(ws, { type: 'error', code: 'unknown_type' });
    }

    if (!ws.roomCode) {
      return send(ws, { type: 'error', code: 'not_in_room' });
    }

    const room = rooms.get(ws.roomCode);
    if (!room) return leave(ws);

    const payload = msg.payload;
    if (JSON.stringify(payload ?? null).length > 48 * 1024) {
      return send(ws, { type: 'error', code: 'payload_too_large' });
    }

    for (const peer of room) {
      if (peer !== ws) send(peer, { type: msg.type, payload: payload ?? null });
    }

    if (msg.type === 'session_end') leave(ws);
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }

    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`VANTA signaling listening on ${PORT}`);
});

server.on('close', () => clearInterval(heartbeat));
