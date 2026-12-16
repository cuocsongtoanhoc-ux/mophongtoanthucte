// Vercel Serverless Function: /api/generate-sim
// Tạo mô phỏng thí nghiệm tương tác đa môn (Toán, Vật lí, Hóa học, Sinh học, Địa lí, Tin học, Kinh tế...)
// Nhận đề bài văn bản, nội dung tệp tải lên, hoặc ảnh chụp màn hình dán trực tiếp (Ctrl+V)
// Hỗ trợ biến môi trường GEMINI_API_KEY trên Vercel HOẶC userApiKey cá nhân gửi từ trình duyệt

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

async function callGeminiModel(modelName, apiKey, parts, useThinkingZero) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig = {
    temperature: 0.35,
    maxOutputTokens: 4096,
    responseMimeType: 'application/json'
  };
  if (useThinkingZero) {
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
    const apiKey = (userApiKey.startsWith('AIza') ? userApiKey : '') || envApiKey;

    if (!apiKey) {
      return res.status(400).json({
        code: 'MISSING_KEY',
        error: 'Máy chủ chưa cấu hình GEMINI_API_KEY. Vui lòng nhập Gemini API Key cá nhân (miễn phí tại aistudio.google.com) để tạo mô phỏng AI.'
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

    const modelsToTry = [
      { name: 'gemini-2.5-flash', thinkingZero: true },
      { name: 'gemini-2.0-flash', thinkingZero: false },
      { name: 'gemini-2.5-flash-lite', thinkingZero: true }
    ];

    let spec = null;
    let lastErr = null;
    for (const m of modelsToTry) {
      try {
        spec = await callGeminiModel(m.name, apiKey, parts, m.thinkingZero);
        if (spec && typeof spec === 'object') break;
      } catch (e) {
        lastErr = e;
        if (e.status === 400 || e.status === 403) break; // Invalid key, no need to retry other models
      }
    }

    if (!spec) {
      const st = lastErr?.status || 500;
      return res.status(st).json({
        code: st === 429 ? 'QUOTA_EXCEEDED' : (st === 403 || st === 400 ? 'INVALID_KEY' : 'AI_ERROR'),
        error: lastErr?.message || 'Không nhận được phản hồi từ Gemini AI'
      });
    }

    return res.status(200).json({ ok: true, spec });
  } catch (err) {
    return res.status(500).json({ code: 'SERVER_ERROR', error: String(err?.message || err) });
  }
};
