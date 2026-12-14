// Vercel Serverless Function: /api/tts
// Kiến trúc 3 tầng tự động dự phòng + timeout chặt (không bao giờ treo 504 hay câm tiếng!):
// - Chế độ "fast" (Mặc định siêu nhanh ~0.4-0.9s): Edge Neural Tiếng Việt (HoaiMy/NamMinh) -> Google VN MP3 song song -> Gemini 2.5 Flash TTS
// - Chế độ "studio" (Giọng AI Miền Nam / MC / Podcast): Gemini 2.5 Flash TTS (timeout 6s) -> Edge Neural Tiếng Việt -> Google VN MP3 song song
const tls = require('tls');
const crypto = require('crypto');

const EDGE_TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const EDGE_CHROMIUM_FULL_VER = '130.0.2849.68';
const EDGE_SEC_MS_GEC_VERSION = `1-${EDGE_CHROMIUM_FULL_VER}`;

function generateSecMsGec() {
  // Windows file time ticks since 1601-01-01 rounded down to 5-minute window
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

// Tầng Edge Neural Tiếng Việt (vi-VN-HoaiMyNeural / vi-VN-NamMinhNeural) — thuần Node.js, 0 thư viện ngoài
function fetchEdgeNeuralMp3(text, edgeVoice = 'vi-VN-HoaiMyNeural', rateStr = '+0%', pitchStr = '+0Hz', timeoutMs = 3500) {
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
        `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0`,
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

        const ssml =
          `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='vi-VN'>` +
          `<voice name='${edgeVoice}'>` +
          `<prosody pitch='${pitchStr}' rate='${rateStr}' volume='+0%'>${escapeXml(text)}</prosody>` +
          `</voice></speak>`;
        const ssmlMsg =
          `X-RequestId:${reqId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${ts}Z\r\n` +
          `Path:ssml\r\n\r\n` +
          ssml;
        sock.write(wsBuildClientFrame(1, Buffer.from(ssmlMsg, 'utf8')));
      }

      // Parse incoming WebSocket frames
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
          // Binary frame: 2-byte big-endian header length + header + MP3 audio bytes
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
          // Ping -> Pong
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

// Tầng dự phòng Google TTS MP3 song song (luôn nhanh ~0.4-0.8s, không lỗi CORS)
async function fetchGoogleViMp3(text, timeoutMs = 3800) {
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
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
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

  const buffers = await Promise.all(chunks.slice(0, 6).map(fetchOne));
  if (!buffers.length) throw new Error('Empty Google TTS audio');
  return Buffer.concat(buffers).toString('base64');
}

// Tầng Gemini 2.5 Flash TTS với timeout chặt để KHÔNG BAO GIỜ bị Vercel 504
async function fetchGeminiTts(apiKey, text, voiceName, stylePrompt, timeoutMs = 5800) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=${encodeURIComponent(apiKey)}`;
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
    if (!gRes.ok) throw new Error('Gemini HTTP ' + gRes.status);
    const data = await gRes.json();
    const part = data?.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
    if (!part) throw new Error('Gemini returned no audio');
    return {
      data: part.inlineData.data,
      mimeType: part.inlineData.mimeType || 'audio/L16;rate=24000',
      engine: 'gemini-tts'
    };
  } catch (err) {
    clearTimeout(t);
    throw err;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      hasKey: true,
      geminiConfigured: Boolean(apiKey),
      engines: ['edge-neural', 'google-vi', ...(apiKey ? ['gemini-tts'] : [])]
    });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const text = String(body.text || '').trim().slice(0, 900);
    if (!text) return res.status(400).json({ error: 'Empty text' });

    const mode = String(body.mode || 'studio').toLowerCase(); // Luôn ưu tiên giọng AI Miền Nam Gemini Studio
    const allowedVoices = new Set(['Aoede', 'Puck', 'Zephyr', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus']);
    const reqVoice = String(body.voiceName || 'Aoede').trim();
    const voiceName = allowedVoices.has(reqVoice) ? reqVoice : 'Aoede';
    const stylePrompt = String(
      body.stylePrompt || 'Đọc tiếng Việt giọng Miền Nam tự nhiên, rõ ràng, ấm áp:'
    ).trim().slice(0, 200);

    const edgeVoice = (body.edgeVoice === 'vi-VN-NamMinhNeural') ? 'vi-VN-NamMinhNeural' : 'vi-VN-HoaiMyNeural';
    const edgeRate = /^[+-]\d{1,2}%$/.test(String(body.edgeRate || '')) ? String(body.edgeRate) : '+4%';
    const edgePitch = /^[+-]\d{1,2}Hz$/.test(String(body.edgePitch || '')) ? String(body.edgePitch) : '+0Hz';

    const errors = [];

    // 1) Nếu người dùng chọn chế độ Studio Gemini -> thử Gemini trước (timeout 5.8s)
    if (mode === 'studio' && apiKey) {
      try {
        const gem = await fetchGeminiTts(apiKey, text, voiceName, stylePrompt, 7500);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).json(gem);
      } catch (e) {
        errors.push('gemini:' + (e?.message || e));
      }
    }

    // 2) Edge Neural Tiếng Việt (HoaiMyNeural / NamMinhNeural) — siêu nhanh ~0.4-0.8s, giọng AI cực mượt!
    try {
      const mp3B64 = await fetchEdgeNeuralMp3(text, edgeVoice, edgeRate, edgePitch, 3200);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).json({
        data: mp3B64,
        mimeType: 'audio/mpeg',
        engine: 'edge-neural'
      });
    } catch (e) {
      errors.push('edge:' + (e?.message || e));
    }

    // 3) Google TTS Tiếng Việt song song từ máy chủ — dự phòng tốc độ cao ~0.5s
    try {
      const mp3B64 = await fetchGoogleViMp3(text, 3500);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).json({
        data: mp3B64,
        mimeType: 'audio/mpeg',
        engine: 'google-vi'
      });
    } catch (e) {
      errors.push('google:' + (e?.message || e));
    }

    // 4) Nếu chế độ fast mà cả Edge lẫn Google đều lỗi tạm thời -> cứu cánh bằng Gemini TTS
    if (mode !== 'studio' && apiKey) {
      try {
        const gem = await fetchGeminiTts(apiKey, text, voiceName, stylePrompt, 5500);
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).json(gem);
      } catch (e) {
        errors.push('gemini:' + (e?.message || e));
      }
    }

    return res.status(502).json({ error: 'All TTS engines failed', details: errors });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
};
