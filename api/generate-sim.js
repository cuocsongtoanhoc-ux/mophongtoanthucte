// Vercel Serverless Function: /api/generate-sim
// Tạo mô phỏng thí nghiệm tương tác đa môn (Toán, Vật lí, Hóa học, Sinh học, Địa lí, Tin học, Kinh tế...)
// Dùng hoàn toàn GEMINI_API_KEY ẩn trong biến môi trường Vercel (người dùng không cần nhập API Key)

const SYSTEM_INSTRUCTION = `Bạn là kiến trúc sư mô phỏng giáo dục HTML5 Canvas & STEM hàng đầu Việt Nam.
Nhiệm vụ: Từ ĐÚNG đề bài/yêu cầu người dùng đưa ra (văn bản, tệp, hoặc ảnh chụp đề bài), thiết kế một mô phỏng tương tác trực quan, sinh động, CHÍNH XÁC 100% theo đúng chủ đề, số liệu và công thức của đề bài đó — tuyệt đối KHÔNG trả về mô phỏng chung chung hay lạc đề.

CHỈ TRẢ VỀ DUY NHẤT 1 ĐỐI TƯỢNG JSON HỢP LỆ (không markdown \`\`\`, không giải thích ngoài JSON) theo đúng cấu trúc:
{
  "subject": "Toán học | Vật lí | Hóa học | Sinh học | Địa lí | Khoa học tự nhiên",
  "icon": "1 emoji phù hợp",
  "shortTitle": "Tên ngắn <= 34 ký tự đúng đề bài",
  "title": "Tiêu đề đầy đủ đúng đề bài/yêu cầu",
  "source": "Xưởng AI Đa Môn • <Tên môn>",
  "statement": "Đề bài thực tế đầy đủ bằng Tiếng Việt rõ ràng, chính xác theo đúng yêu cầu người dùng",
  "sliders": [
    { "key": "a", "label": "Tên thông số 1", "min": 1, "max": 20, "step": 0.5, "unit": "m", "default": 10 }
  ],
  "modelDesc": "Mô hình toán học / công thức khoa học chuẩn dùng thẻ <span class=\\"math-chip\\">...</span> với ký hiệu chuẩn SGK",
  "metricsCode": "Thân hàm JS (CHỈ phần thân, không bọc function(){}) nhận biến (p) và return mảng đúng 4 thẻ: [{label, value, color}]. Màu hợp lệ: text-indigo-600, text-sky-600, text-rose-600, text-emerald-600, text-amber-600.",
  "stepsCode": "Thân hàm JS (CHỈ phần thân, không bọc function(){}) nhận biến (p) và return mảng 3–4 bước: [{title:'Bước 1: ...', body:'...'}]. Công thức bọc trong <span class=\\"math-chip\\">...</span>, tính số liệu động từ p.",
  "drawCode": "Thân hàm JS (CHỈ phần thân, không bọc function(){}) nhận (ctx, w, h, p, t, H) để vẽ mô phỏng 2D/3D trực quan sắc nét trên Canvas kích thước w x h theo thời gian t (giây). Mở đầu bằng H.drawStudioBackdrop(w, h, '#eef2ff'); vẽ mô hình vật thể/hình học/đồ thị ĐÚNG với bài toán người dùng yêu cầu, có chuyển động theo t, nhãn số liệu tiếng Việt rõ ràng, không tràn khung."
}

QUY TẮC BẮT BUỘC:
- Có từ 2 đến 4 thanh trượt trong "sliders", mỗi key chỉ gồm chữ cái/số tiếng Anh (a, b, v0, alpha, L, R, m, T...), default nằm giữa min và max.
- Trong "metricsCode", "stepsCode", "drawCode": chỉ dùng JS thuần an toàn, KHÔNG lỗi cú pháp, KHÔNG gọi hàm bên ngoài ngoài Math, ctx và H.drawStudioBackdrop(w, h, hex), H.drawSkyAndGround(w, h, groundRatio), H.drawCloud(x, y, scale), H.drawArrow(x1, y1, x2, y2, color, width).
- Phải trả về giá trị hợp lệ (return [...]) trong metricsCode và stepsCode.
- Nếu có ảnh chụp đề bài, đọc chính xác toàn bộ số liệu và yêu cầu trong ảnh để đưa vào đề bài, thanh trượt, hình vẽ và lời giải.`;

let cachedDiscoveredModels = null;

function extractJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first !== -1 && last > first) {
      return JSON.parse(cleaned.slice(first, last + 1));
    }
    throw new Error('Phản hồi AI không phải JSON hợp lệ');
  }
}

async function discoverFlashModels(apiKey) {
  if (cachedDiscoveredModels && cachedDiscoveredModels.length) return cachedDiscoveredModels;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    if (!res.ok) return [];
    const data = await res.json();
    const list = (data.models || [])
      .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => String(m.name || '').replace(/^models\//, ''))
      .filter(name => /gemini/i.test(name) && /flash/i.test(name) && !/(tts|image|audio|embedding|live|exp|thinking|robotics)/i.test(name));
    // Sort newest version first, preferring flash-lite then flash for Vercel speed
    list.sort((a, b) => {
      const va = parseFloat((a.match(/gemini-(\d+(?:\.\d+)?)/i) || [0, '0'])[1]) || 0;
      const vb = parseFloat((b.match(/gemini-(\d+(?:\.\d+)?)/i) || [0, '0'])[1]) || 0;
      if (vb !== va) return vb - va;
      const la = /lite/i.test(a) ? 1 : 0;
      const lb = /lite/i.test(b) ? 1 : 0;
      return lb - la;
    });
    cachedDiscoveredModels = list.slice(0, 5);
    return cachedDiscoveredModels;
  } catch (_) {
    return [];
  }
}

async function callGeminiModel(modelName, apiKey, parts, allowThinkingZero = true) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig = {
    temperature: 0.35,
    maxOutputTokens: 4096,
    responseMimeType: 'application/json'
  };
  if (allowThinkingZero) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const gRes = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
      contents: [{ role: 'user', parts }],
      generationConfig
    })
  });

  if (!gRes.ok) {
    const errTxt = await gRes.text().catch(() => '');
    // If the model does not support thinkingConfig, retry once without it
    if (gRes.status === 400 && allowThinkingZero && /thinking/i.test(errTxt)) {
      return callGeminiModel(modelName, apiKey, parts, false);
    }
    const err = new Error(`Gemini ${modelName} HTTP ${gRes.status}: ${errTxt.slice(0, 220)}`);
    err.status = gRes.status;
    throw err;
  }

  const data = await gRes.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
  if (!rawText) {
    const err = new Error(`Gemini ${modelName} trả về nội dung rỗng`);
    err.status = 502;
    throw err;
  }
  return extractJsonObject(rawText);
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const envApiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, hasKey: Boolean(envApiKey) });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const userApiKey = String(body.userApiKey || '').trim();
    const apiKey = envApiKey || (userApiKey.startsWith('AIza') ? userApiKey : '');

    if (!apiKey) {
      return res.status(503).json({
        code: 'SERVICE_UNAVAILABLE',
        error: 'Hệ thống AI đang bảo trì cấu hình máy chủ. Vui lòng thử lại sau ít phút.'
      });
    }

    const prompt = String(body.prompt || '').trim().slice(0, 4000);
    const subject = String(body.subject || 'Tự động nhận diện').trim().slice(0, 80);
    const fileText = String(body.fileText || '').trim().slice(0, 5000);
    const imageBase64 = body.imageBase64 ? String(body.imageBase64) : null;
    const imageMimeType = body.imageMimeType ? String(body.imageMimeType) : 'image/png';

    const parts = [];
    let userText = `Môn học ưu tiên: ${subject}.\n`;
    if (prompt) userText += `Yêu cầu / Đề bài cần mô phỏng CHÍNH XÁC:\n${prompt}\n`;
    if (fileText) userText += `Nội dung tệp đính kèm:\n${fileText}\n`;
    if (!prompt && !fileText && imageBase64) {
      userText += 'Hãy đọc kỹ đề bài trong hình ảnh đính kèm và tạo mô phỏng tương tác + lời giải chi tiết đúng theo đề bài đó.';
    }
    parts.push({ text: userText });

    if (imageBase64) {
      const cleanB64 = imageBase64.includes(',') ? imageBase64.split(',').pop() : imageBase64;
      parts.push({
        inlineData: {
          mimeType: imageMimeType,
          data: cleanB64
        }
      });
    }

    // Priority list: latest fast models first (gemini-3.5-flash-lite recommended by Google API)
    const primaryModels = [
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
      'gemini-3-flash-preview',
      'gemini-2.5-flash'
    ];

    let spec = null;
    let lastErr = null;
    const tried = new Set();

    for (const modelName of primaryModels) {
      tried.add(modelName);
      try {
        spec = await callGeminiModel(modelName, apiKey, parts, true);
        if (spec && typeof spec === 'object') break;
      } catch (e) {
        lastErr = e;
        if (e.status === 403) break; // Permission/invalid key
      }
    }

    // Auto-discover active Flash models if hardcoded names returned 404/error
    if (!spec && lastErr?.status !== 403) {
      const discovered = await discoverFlashModels(apiKey);
      for (const modelName of discovered) {
        if (tried.has(modelName)) continue;
        tried.add(modelName);
        try {
          spec = await callGeminiModel(modelName, apiKey, parts, true);
          if (spec && typeof spec === 'object') break;
        } catch (e) {
          lastErr = e;
        }
      }
    }

    if (!spec) {
      const st = lastErr?.status || 500;
      const friendly = st === 429
        ? 'Hệ thống AI đang có nhiều lượt sử dụng cùng lúc. Vui lòng chờ vài giây rồi bấm "Tạo mô phỏng ngay" lại nhé!'
        : 'Chưa kết nối được máy chủ AI lúc này. Vui lòng thử lại sau vài giây nhé!';
      return res.status(st).json({
        code: st === 429 ? 'QUOTA_EXCEEDED' : 'AI_ERROR',
        error: friendly
      });
    }

    return res.status(200).json({ ok: true, spec });
  } catch (err) {
    return res.status(500).json({
      code: 'SERVER_ERROR',
      error: 'Có sự cố tạm thời khi xử lý đề bài. Vui lòng thử lại nhé!'
    });
  }
};
