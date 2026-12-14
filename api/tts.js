// Vercel Serverless Function: /api/tts
// Kiến trúc tiết kiệm hạn mức Gemini Free Tier + tự động chuyển model dự phòng khi gặp 429:
// 1) Gemini TTS (tự xoay vòng gemini-2.5-flash-preview-tts -> gemini-2.5-pro-preview-tts, hỗ trợ nhiều API key cách nhau dấu phẩy)
// 2) Edge Neural Tiếng Việt (vi-VN-HoaiMyNeural / vi-VN-NamMinhNeural)
// 3) Google Translate TTS Tiếng Việt (dự phòng máy chủ)
const tls = require('tls');
const crypto = require('crypto');

const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_CHROMIUM_FULL_VER = '143.0.3650.75';
const EDGE_SEC_MS_GEC_VERSION = `1-${EDGE_CHROMIUM_FULL_VER}`;

function generateSecMsGec() {
  const unixSec = Date.now() / 1000;
  let ticks = unixSec + 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e7;
  const str = `${Math.floor(ticks)}${EDGE_TRUSTED_CLIENT_TOKEN}`;
  return crypto.createHash('sha256').update(str, 'ascii').digest('hex').toUpperCase();
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wsBuildClientFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  const frame = Buffer.alloc(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    off = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeUInt32BE(0, 2);
    frame.writeUInt32BE(len, 6);
    off = 10;
  }
  const mask = crypto.randomBytes(4);
  mask.copy(frame, off);
  off += 4;
  for (let i = 0; i < len; i++) {
    frame[off + i] = payloadBuf[i] ^ mask[i & 3];
  }
  return frame;
}

function fetchEdgeNeuralMp3(text, edgeVoice = 'vi-VN-HoaiMyNeural', rateStr = '+0%', pitchStr = '+0Hz', timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch (_) {}
      if (err) reject(err);
      else resolve(val);
    };

    const reqId = crypto.randomBytes(16).toString('hex');
    const secMsGec = generateSecMsGec();
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase();
    const wsKey = crypto.randomBytes(16).toString('base64');
    const path = `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${EDGE_TRUSTED_CLIENT_TOKEN}&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}&ConnectionId=${reqId}`;

    const sock = tls.connect({
      host: 'speech.platform.bing.com',
      port: 443,
      servername: 'speech.platform.bing.com'
    });

    const timer = setTimeout(() => done(new Error('Edge TTS timeout')), timeoutMs);

    let upgraded = false;
    let recvBuf = Buffer.alloc(0);
    const audioChunks = [];

    sock.on('secureConnect', () => {
      const handshake = [
        `GET ${path} HTTP/1.1`,
        'Host: speech.platform.bing.com',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${wsKey}`,
        'Sec-WebSocket-Version: 13',
        'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
        'Pragma: no-cache',
        'Cache-Control: no-cache',
        `Cookie: muid=${muid};`,
        `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`,
        '',
        ''
      ].join('\r\n');
      sock.write(handshake);
    });

    sock.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);

      if (!upgraded) {
        const idx = recvBuf.indexOf('\r\n\r\n');
        if (idx === -1) return;
        const head = recvBuf.slice(0, idx).toString('utf8');
        if (!/^HTTP\/1\.1 101\b/i.test(head)) {
          return done(new Error('Edge WS handshake rejected: ' + head.split('\r\n')[0]));
        }
        upgraded = true;
        recvBuf = recvBuf.slice(idx + 4);

        const ts = new Date().toUTCString();
        const cfgMsg =
          `X-Timestamp:${ts}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}`;
        sock.write(wsBuildClientFrame(1, Buffer.from(cfgMsg, 'utf8')));

        // Chèn khoảng nghỉ tự nhiên kiểu giáo viên giảng bài (SSML break chuẩn của Microsoft Neural)
        const naturalXml = escapeXml(text)
          .replace(/(Bước\s*\d+\.)\s*/gi, "$1<break time='320ms'/> ")
          .replace(/([.!?])\s+/g, "$1<break time='260ms'/> ");
        const ssml =
          `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='vi-VN'>` +
          `<voice name='${edgeVoice}'>` +
          `<prosody pitch='${pitchStr}' rate='${rateStr}' volume='+0%'>${naturalXml}</prosody>` +
          `</voice></speak>`;
        const ssmlMsg =
          `X-RequestId:${reqId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${ts}Z\r\n` +
          `Path:ssml\r\n\r\n` +
          ssml;
        sock.write(wsBuildClientFrame(1, Buffer.from(ssmlMsg, 'utf8')));
      }

      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let off = 2;
        if (payloadLen === 126) {
          if (recvBuf.length < 4) break;
          payloadLen = recvBuf.readUInt16BE(2);
          off = 4;
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) break;
          const hi = recvBuf.readUInt32BE(2);
          const lo = recvBuf.readUInt32BE(6);
          payloadLen = hi * 4294967296 + lo;
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < off + maskLen + payloadLen) break;

        let payload = recvBuf.slice(off + maskLen, off + maskLen + payloadLen);
        if (masked) {
          const m = recvBuf.slice(off, off + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
        }
        recvBuf = recvBuf.slice(off + maskLen + payloadLen);

        if (opcode === 2 && payload.length >= 2) {
          const hLen = payload.readUInt16BE(0);
          if (payload.length > 2 + hLen) {
            audioChunks.push(payload.slice(2 + hLen));
          }
        } else if (opcode === 1) {
          const txt = payload.toString('utf8');
          if (txt.includes('Path:turn.end')) {
            if (!audioChunks.length) return done(new Error('Edge TTS returned empty audio'));
            return done(null, Buffer.concat(audioChunks).toString('base64'));
          }
        } else if (opcode === 8) {
          if (audioChunks.length) return done(null, Buffer.concat(audioChunks).toString('base64'));
          return done(new Error('Edge WS closed before audio'));
        } else if (opcode === 9) {
          try { sock.write(wsBuildClientFrame(10, payload)); } catch (_) {}
        }
      }
    });

    sock.on('error', (err) => done(err));
    sock.on('close', () => {
      if (!settled) {
        if (audioChunks.length) done(null, Buffer.concat(audioChunks).toString('base64'));
        else done(new Error('Edge WS closed'));
      }
    });
  });
}

async function fetchGoogleViMp3(text, timeoutMs = 4500) {
  const chunks = [];
  const words = text.split(/\s+/);
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 170) {
      if (cur) chunks.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur) chunks.push(cur.trim());

  const fetchOne = async (part) => {
    const q = encodeURIComponent(part);
    const urls = [
      `https://translate.google.com/translate_tts?ie=UTF-8&tl=vi&client=tw-ob&q=${q}`,
      `https://translate.googleapis.com/translate_tts?ie=UTF-8&tl=vi&client=gtx&q=${q}`
    ];
    for (const u of urls) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const r = await fetch(u, {
          signal: ctrl.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
            'Referer': 'https://translate.google.com/'
          }
        });
        clearTimeout(t);
        if (r.ok) {
          const ab = await r.arrayBuffer();
          if (ab && ab.byteLength > 200) return Buffer.from(ab);
        }
      } catch (_) {
        clearTimeout(t);
      }
    }
    throw new Error('Google VI TTS unavailable');
  };

  const buffers = await Promise.all(chunks.slice(0, 8).map(fetchOne));
  if (!buffers.length) throw new Error('Empty Google TTS audio');
  return Buffer.concat(buffers).toString('base64');
}

// Gọi Gemini TTS với xoay vòng model (Flash TTS -> Pro TTS) để tận dụng tối đa hạn mức miễn phí
async function fetchGeminiTtsSingle(apiKey, model, text, voiceName, stylePrompt, timeoutMs = 6800) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const gRes = await fetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: `${stylePrompt}\n"${text}"` }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName } }
          }
        }
      })
    });
    clearTimeout(t);
    if (!gRes.ok) {
      const e = new Error(`Gemini ${model} HTTP ${gRes.status}`);
      e.status = gRes.status;
      throw e;
    }
    const data = await gRes.json();
    const part = data?.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
    if (!part) throw new Error(`Gemini ${model} returned no audio`);
    return {
      data: part.inlineData.data,
      mimeType: part.inlineData.mimeType || 'audio/L16;rate=24000',
      engine: 'gemini-tts',
      model
    };
  } catch (err) {
    clearTimeout(t);
    throw err;
  }
}

async function fetchGeminiTtsWithPool(apiKeys, text, voiceName, stylePrompt) {
  const models = ['gemini-2.5-flash-preview-tts', 'gemini-2.5-pro-preview-tts'];
  let sawQuota = false;
  const errs = [];
  for (const key of apiKeys) {
    for (const model of models) {
      try {
        return await fetchGeminiTtsSingle(key, model, text, voiceName, stylePrompt, 6800);
      } catch (e) {
        if (e?.status === 429) sawQuota = true;
        errs.push(`${model}:${e?.status || e?.message}`);
      }
    }
  }
  const err = new Error(sawQuota ? 'GEMINI_QUOTA_429' : errs.join('; '));
  err.quotaExceeded = sawQuota;
  throw err;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const rawKeys = (process.env.GEMINI_API_KEY || '').trim();
  const apiKeys = rawKeys.split(/[,\n;]+/).map(k => k.trim()).filter(Boolean);

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      hasKey: apiKeys.length > 0,
      keyCount: apiKeys.length,
      geminiConfigured: apiKeys.length > 0,
      engines: [...(apiKeys.length ? ['gemini-tts'] : []), 'edge-neural', 'google-vi']
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const text = String(body.text || '').trim().slice(0, 900);
    if (!text) return res.status(400).json({ error: 'Empty text' });

    const mode = String(body.mode || 'studio').toLowerCase();
    const allowedVoices = new Set(['Aoede', 'Puck', 'Zephyr', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus']);
    const reqVoice = String(body.voiceName || 'Aoede').trim();
    const voiceName = allowedVoices.has(reqVoice) ? reqVoice : 'Aoede';
    const stylePrompt = String(
      body.stylePrompt || 'Đọc tiếng Việt giọng Miền Nam tự nhiên, rõ ràng, ấm áp:'
    ).trim().slice(0, 200);

    const edgeVoice = (body.edgeVoice === 'vi-VN-NamMinhNeural') ? 'vi-VN-NamMinhNeural' : 'vi-VN-HoaiMyNeural';
    const edgeRate = /^[+-]\d{1,2}%$/.test(String(body.edgeRate || '')) ? String(body.edgeRate) : '+6%';
    const edgePitch = /^[+-]\d{1,2}Hz$/.test(String(body.edgePitch || '')) ? String(body.edgePitch) : '+0Hz';

    const errors = [];
    let geminiQuotaExceeded = false;

    // 1) Ưu tiên 1: Giọng AI Miền Nam Gemini (tự xoay vòng Flash TTS -> Pro TTS & nhiều key nếu có)
    if (mode === 'studio' && apiKeys.length > 0) {
      try {
        const gem = await fetchGeminiTtsWithPool(apiKeys, text, voiceName, stylePrompt);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).json(gem);
      } catch (e) {
        if (e?.quotaExceeded) geminiQuotaExceeded = true;
        errors.push('gemini:' + (e?.message || e));
      }
    }

    // 2) Dự phòng 1: Edge Neural Tiếng Việt (HoaiMyNeural / NamMinhNeural)
    try {
      const mp3B64 = await fetchEdgeNeuralMp3(text, edgeVoice, edgeRate, edgePitch, 4500);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).json({
        data: mp3B64,
        mimeType: 'audio/mpeg',
        engine: 'edge-neural',
        quotaFallback: geminiQuotaExceeded
      });
    } catch (e) {
      errors.push('edge:' + (e?.message || e));
    }

    // 3) Dự phòng 2: Google TTS Tiếng Việt từ máy chủ
    try {
      const mp3B64 = await fetchGoogleViMp3(text, 4500);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).json({
        data: mp3B64,
        mimeType: 'audio/mpeg',
        engine: 'google-vi',
        quotaFallback: geminiQuotaExceeded
      });
    } catch (e) {
      errors.push('google:' + (e?.message || e));
    }

    return res.status(geminiQuotaExceeded ? 429 : 502).json({
      error: geminiQuotaExceeded ? 'GEMINI_QUOTA_EXCEEDED' : 'All TTS engines failed',
      quotaExceeded: geminiQuotaExceeded,
      details: errors
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
};
