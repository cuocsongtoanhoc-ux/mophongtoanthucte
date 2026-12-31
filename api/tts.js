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
function pcmBase64ToWavBufferServer(b64, sampleRate = 24000) {
  const pcm = Buffer.from(b64, 'base64');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function lookupVercelBlobCache(blobToken, cacheKeyHash) {
  if (!blobToken) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2200);
  try {
    const prefix = `tts-v2/${cacheKeyHash}`;
    const res = await fetch(`https://blob.vercel-storage.com?prefix=${encodeURIComponent(prefix)}&limit=3`, {
      method: 'GET',
      signal: ctrl.signal,
      headers: {
        'Authorization': `Bearer ${blobToken}`,
        'x-api-version': '7'
      }
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    const blobs = Array.isArray(data?.blobs) ? data.blobs : [];
    // Prefer Gemini Southern .wav if present, otherwise Google Neural2 .mp3
    const wavHit = blobs.find(b => b.pathname === `${prefix}.wav`);
    if (wavHit && wavHit.url) return { url: wavHit.url, mimeType: 'audio/wav', engine: 'gemini-tts' };
    const mp3Hit = blobs.find(b => b.pathname === `${prefix}.mp3`);
    if (mp3Hit && mp3Hit.url) return { url: mp3Hit.url, mimeType: 'audio/mpeg', engine: 'google-neural2' };
    return null;
  } catch (_) {
    clearTimeout(timer);
    return null;
  }
}

async function saveToVercelBlobCache(blobToken, cacheKeyHash, audioBuffer, ext = 'wav', contentType = 'audio/wav') {
  if (!blobToken || !audioBuffer || audioBuffer.length < 200) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const pathname = `tts-v2/${cacheKeyHash}.${ext}`;
    const res = await fetch(`https://blob.vercel-storage.com/${pathname}`, {
      method: 'PUT',
      signal: ctrl.signal,
      headers: {
        'Authorization': `Bearer ${blobToken}`,
        'x-api-version': '7',
        'x-content-type': contentType,
        'x-cache-control-max-age': '31536000',
        'x-add-random-suffix': '0'
      },
      body: audioBuffer
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return data?.url || null;
  } catch (_) {
    clearTimeout(timer);
    return null;
  }
}

async function fetchGoogleCloudNeural2Mp3(gttsKey, text, isMale = true, timeoutMs = 6000, geminiVoice = 'Puck') {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Đa dạng 4 giọng tiếng Việt tự nhiên (Nam & Nữ, đều nằm trong gói miễn phí Google Cloud!)
    const voiceMap = {
      Puck: { name: 'vi-VN-Neural2-D', rate: 1.07, pitch: 0.6 },       // Nam MC sôi động
      Charon: { name: 'vi-VN-Wavenet-B', rate: 1.02, pitch: -0.6 },    // Nam trầm ấm, chững chạc
      Fenrir: { name: 'vi-VN-Wavenet-D', rate: 1.04, pitch: 0.0 },     // Nam podcast rõ ràng
      Orus: { name: 'vi-VN-Wavenet-B', rate: 1.00, pitch: -0.8 },      // Nam trầm
      Aoede: { name: 'vi-VN-Neural2-A', rate: 1.05, pitch: 0.8 },      // Nữ cô giáo ngọt ngào
      Zephyr: { name: 'vi-VN-Wavenet-A', rate: 1.08, pitch: 1.2 },     // Nữ trẻ trung, tươi vui
      Leda: { name: 'vi-VN-Wavenet-C', rate: 1.03, pitch: 0.4 },       // Nữ truyền cảm
      Kore: { name: 'vi-VN-Neural2-A', rate: 1.04, pitch: 0.4 }        // Nữ dịu dàng
    };
    const picked = voiceMap[geminiVoice] || (isMale ? voiceMap.Puck : voiceMap.Aoede);
    const voiceName = picked.name;
    const ssmlBody = escapeXml(text)
      .replace(/(Bước\s*\d+\.)\s*/gi, "$1<break time='240ms'/> ")
      .replace(/([.!?])\s+/g, "$1<break time='200ms'/> ")
      .replace(/:\s+/g, ":<break time='140ms'/> ");
    const ssml = `<speak>${ssmlBody}</speak>`;
    const res = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(gttsKey)}`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { ssml },
        voice: { languageCode: 'vi-VN', name: voiceName },
        audioConfig: {
          audioEncoding: 'MP3',
          speakingRate: picked.rate,
          pitch: picked.pitch,
          effectsProfileId: ['headphone-class-device']
        }
      })
    });
    clearTimeout(timer);
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`Google Cloud TTS HTTP ${res.status}: ${errTxt.slice(0, 100)}`);
    }
    const data = await res.json();
    if (!data?.audioContent) throw new Error('Google Cloud TTS returned empty audio');
    return {
      data: data.audioContent,
      mimeType: 'audio/mpeg',
      engine: 'google-neural2',
      voice: voiceName
    };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function fetchGeminiTtsSingle(apiKey, model, text, voiceName, stylePrompt, timeoutMs = 11500) {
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
        return await fetchGeminiTtsSingle(key, model, text, voiceName, stylePrompt, 11500);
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
  const gttsKey = (process.env.GOOGLE_TTS_API_KEY || '').trim();
  const blobToken = (process.env.BLOB_READ_WRITE_TOKEN || '').trim();

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      ok: true,
      hasKey: apiKeys.length > 0 || gttsKey.length > 0,
      keyCount: apiKeys.length,
      geminiConfigured: apiKeys.length > 0,
      googleNeural2Ready: gttsKey.length > 0,
      blobCacheReady: blobToken.length > 0,
      engines: [
        ...(blobToken ? ['vercel-blob-cdn'] : []),
        ...(gttsKey ? ['google-neural2'] : []),
        ...(apiKeys.length ? ['gemini-tts'] : []),
        'edge-neural',
        'google-vi'
      ]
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
      body.stylePrompt || 'Đọc hoàn toàn bằng Tiếng Việt giọng Miền Nam (Sài Gòn) trẻ trung, sôi động, ấm áp, truyền cảm và cuốn hút như MC giáo dục:'
    ).trim().slice(0, 280);

    const edgeVoice = (body.edgeVoice === 'vi-VN-NamMinhNeural') ? 'vi-VN-NamMinhNeural' : 'vi-VN-HoaiMyNeural';
    const edgeRate = /^[+-]\d{1,2}%$/.test(String(body.edgeRate || '')) ? String(body.edgeRate) : '+6%';
    const edgePitch = /^[+-]\d{1,2}Hz$/.test(String(body.edgePitch || '')) ? String(body.edgePitch) : '+0Hz';

    // 0) Tầng 0 — Vercel Blob Global CDN Cache (Singapore Edge): áp dụng cho MỌI chế độ (auto & studio) để phát tức thì ~0.1s!
    const cacheHash = crypto
      .createHash('sha256')
      .update(`v2|${voiceName}|${text}`)
      .digest('hex')
      .slice(0, 32);

    if (blobToken) {
      const cachedHit = await lookupVercelBlobCache(blobToken, cacheHash);
      if (cachedHit) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).json({
          url: cachedHit.url,
          mimeType: cachedHit.mimeType,
          engine: cachedHit.engine,
          cached: true
        });
      }
    }

    const errors = [];
    let geminiQuotaExceeded = false;
    const isMaleVoice = edgeVoice === 'vi-VN-NamMinhNeural' || ['Puck', 'Charon', 'Fenrir', 'Orus'].includes(voiceName);
    const preferGemini = Boolean(body.preferGemini);

    // 1) Ưu tiên 1 (Siêu nhanh ~0.3s, 1M ký tự miễn phí/tháng): Google Cloud Neural2/WaveNet MP3 -> lưu vĩnh viễn vào Vercel Blob
    if (!preferGemini && gttsKey) {
      try {
        const gRes = await fetchGoogleCloudNeural2Mp3(gttsKey, text, isMaleVoice, 6000, voiceName);
        if (blobToken && gRes?.data) {
          const mp3Buf = Buffer.from(gRes.data, 'base64');
          const savedUrl = await saveToVercelBlobCache(blobToken, cacheHash, mp3Buf, 'mp3', 'audio/mpeg');
          if (savedUrl) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.status(200).json({
              url: savedUrl,
              mimeType: 'audio/mpeg',
              engine: 'google-neural2',
              voice: gRes.voice,
              cached: false,
              savedToBlob: true
            });
          }
        }
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).json(gRes);
      } catch (e) {
        errors.push('google-neural2:' + (e?.message || e));
      }
    }

    // 2) Dự phòng / Khi yêu cầu đặc biệt Gemini Miền Nam: Gemini TTS -> lưu vĩnh viễn vào Vercel Blob
    if (mode === 'studio' && apiKeys.length > 0) {
      try {
        const gem = await fetchGeminiTtsWithPool(apiKeys, text, voiceName, stylePrompt);
        if (blobToken && gem && gem.data) {
          const srMatch = String(gem.mimeType || '').match(/rate=(\d+)/);
          const sr = srMatch ? parseInt(srMatch[1], 10) : 24000;
          const wavBuf = /wav|mpeg|mp3/i.test(gem.mimeType || '')
            ? Buffer.from(gem.data, 'base64')
            : pcmBase64ToWavBufferServer(gem.data, sr);
          const savedUrl = await saveToVercelBlobCache(blobToken, cacheHash, wavBuf, 'wav', 'audio/wav');
          if (savedUrl) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.status(200).json({
              url: savedUrl,
              mimeType: 'audio/wav',
              engine: 'gemini-tts',
              model: gem.model,
              cached: false,
              savedToBlob: true
            });
          }
        }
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
