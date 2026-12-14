// Vercel Serverless Function: /api/generate-sim
// Tạo mô phỏng thí nghiệm tương tác đa môn (Toán, Vật lí, Hóa học, Sinh học, Địa lí, Tin học, Kinh tế...)
// Nhận đề bài văn bản, nội dung tệp tải lên, hoặc ảnh chụp màn hình dán trực tiếp (Ctrl+V)
// Dùng chung biến môi trường GEMINI_API_KEY đã cấu hình trên Vercel

const SYSTEM_INSTRUCTION = `Bạn là kiến trúc sư mô phỏng giáo dục HTML5 Canvas & STEM hàng đầu Việt Nam.
Nhiệm vụ: Từ đề bài thực tế (văn bản, tệp, hoặc ảnh chụp đề bài), thiết kế một mô phỏng tương tác trực quan, sinh động, đầy đủ thanh trượt thông số, thẻ số liệu, đồ thị/thí nghiệm chuyển động theo thời gian t và lời giải từng bước chuẩn sách giáo khoa.

CHỈ TRẢ VỀ DUY NHẤT 1 ĐỐI TƯỢNG JSON HỢP LỆ (không markdown \`\`\`, không giải thích ngoài JSON) theo đúng cấu trúc:
{
  "subject": "Toán học | Vật lí | Hóa học | Sinh học | Địa lí | Khoa học tự nhiên",
  "icon": "1 emoji phù hợp",
  "shortTitle": "Tên ngắn <= 32 ký tự",
  "title": "Tiêu đề đầy đủ của bài toán/thí nghiệm",
  "source": "Xưởng AI Đa Môn • <Tên môn>",
  "statement": "Đề bài thực tế đầy đủ bằng Tiếng Việt rõ ràng, chính xác",
  "sliders": [
    { "key": "a", "label": "Tên thông số 1", "min": 1, "max": 20, "step": 0.5, "unit": "m", "default": 10 }
  ],
  "modelDesc": "Mô hình toán học / công thức khoa học dùng thẻ <span class=\\"math-chip\\">...</span> với ký hiệu chuẩn SGK",
  "metricsCode": "Thân hàm JS nhận biến (p) trả về mảng đúng 4 thẻ: [{label, value, color}]. Màu hợp lệ: text-indigo-600, text-sky-600, text-rose-600, text-emerald-600, text-amber-600.",
  "stepsCode": "Thân hàm JS nhận biến (p) trả về mảng 4 bước: [{title:'Bước 1: ...', body:'...'}]. Công thức bọc trong <span class=\\"math-chip\\">...</span>, dùng số liệu tính động từ p.",
  "drawCode": "Thân hàm JS nhận (ctx, w, h, p, t, H) để vẽ mô phỏng 2D/3D trực quan sắc nét trên Canvas kích thước w x h theo thời gian t (giây). Mở đầu bằng H.drawStudioBackdrop(w, h, '#eef2ff'); vẽ mô hình vật thể chuyển động + trục/đồ thị + nhãn số liệu rõ ràng, không tràn khung."
}

QUY TẮC BẮT BUỘC:
- Có từ 2 đến 4 thanh trượt trong "sliders", key chỉ gồm chữ cái/số (a, b, v0, L, T...).
- "metricsCode", "stepsCode", "drawCode" phải là mã JavaScript thuần an toàn, KHÔNG lỗi cú pháp, KHÔNG dùng ký tự xuống dòng chưa thoát trong chuỗi JSON.
- Nếu có ảnh chụp đề bài, đọc chính xác toàn bộ số liệu và yêu cầu trong ảnh để đưa vào đề bài và lời giải.`;

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();

  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, hasKey: Boolean(apiKey) });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY not configured on Vercel' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const prompt = String(body.prompt || '').trim().slice(0, 4000);
    const subject = String(body.subject || 'Tự động nhận diện').trim().slice(0, 80);
    const fileText = String(body.fileText || '').trim().slice(0, 5000);
    const imageBase64 = body.imageBase64 ? String(body.imageBase64) : null;
    const imageMimeType = body.imageMimeType ? String(body.imageMimeType) : 'image/png';

    const parts = [];
    let userText = `Môn học ưu tiên: ${subject}.\n`;
    if (prompt) userText += `Yêu cầu / Đề bài:\n${prompt}\n`;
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

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
    const gRes = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_INSTRUCTION }] },
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.4,
          responseMimeType: 'application/json'
        }
      })
    });

    if (!gRes.ok) {
      const errTxt = await gRes.text().catch(() => '');
      return res.status(gRes.status).json({ error: 'Gemini API error', detail: errTxt.slice(0, 300) });
    }

    const data = await gRes.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
    if (!rawText) return res.status(502).json({ error: 'Empty AI response' });

    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const spec = JSON.parse(cleaned);
    return res.status(200).json({ ok: true, spec });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
};
