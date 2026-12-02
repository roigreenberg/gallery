async function callGeminiWithFallback(apiKey, payload) {
  const candidateModels = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.0-flash'];
  let lastErr = '';

  for (const model of candidateModels) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) return await res.json();
    lastErr = `${model}: ${res.status} - ${await res.text()}`;
  }

  // גיבוי אוטומטי: שליפת רשימת המודלים הזמינים מגוגל ובחירת מודל flash פעיל
  try {
    const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
    if (listRes.ok) {
      const listData = await listRes.json();
      const available = (listData.models || []).filter(m =>
        (m.supportedGenerationMethods || []).includes('generateContent') &&
        m.name.includes('flash')
      );
      for (const m of available.slice(0, 3)) {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/${m.name}:generateContent?key=${apiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (res.ok) return await res.json();
        lastErr = `${m.name}: ${res.status} - ${await res.text()}`;
      }
    }
  } catch (e) {}

  throw new Error(`Gemini error: ${lastErr}`);
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
          'Access-Control-Allow-Headers': '*',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': 'application/json'
    };

    // אימות משתמש מול Firebase
    const authHeader = request.headers.get('Authorization') || '';
    const idToken = authHeader.replace(/^Bearer\s+/i, '');
    if (!idToken) {
      return new Response(JSON.stringify({ error: 'Unauthorized: Missing token' }), { status: 401, headers: corsHeaders });
    }

    try {
      const verifyRes = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=AIzaSyA42fi1KrzhQ1BEUwT-HmxyVLYa9ThH6Aw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken })
      });
      const verifyData = await verifyRes.json();
      const user = verifyData?.users?.[0];
      if (!user || user.email !== 'roigreenberg@gmail.com') {
        return new Response(JSON.stringify({ error: 'Forbidden: Unauthorized user' }), { status: 403, headers: corsHeaders });
      }
    } catch (authErr) {
      return new Response(JSON.stringify({ error: 'Auth failed', details: authErr.message }), { status: 401, headers: corsHeaders });
    }

    const url = new URL(request.url);

    // ניתוח תמונה עם Gemini AI (/analyze)
    if (url.pathname === '/analyze' || request.headers.get('X-Action') === 'analyze') {
      const apiKey = env.GEMINI_API_KEY;
      if (!apiKey) {
        return new Response(JSON.stringify({ error: 'GEMINI_API_KEY is not configured in Cloudflare Worker Settings' }), { status: 500, headers: corsHeaders });
      }

      const { base64Data, exifData, speciesHint } = await request.json();
      if (!base64Data) {
        return new Response(JSON.stringify({ error: 'Missing base64Data' }), { status: 400, headers: corsHeaders });
      }

      const hintParts = [speciesHint?.species_he, speciesHint?.species_en, speciesHint?.species_la].filter(Boolean);
      const hintInstruction = hintParts.length > 0
        ? `\n\nהנחיה מחייבת מהצלם: המין בתמונה זו הוא "${hintParts.join(' / ')}". חובה להתבסס אך ורק על זיהוי זה בכל השדות — כולל תרגום ועדכון מדויק של species_hebrew, species_en, species_latin, הכותרות, התיאורים, הכיתוב ההומוריסטי והתגיות! אסור לנחש מין אחר.`
        : '';

      const prompt = `אתה בוט מומחה לצילום טבע, זואולוגיה ובוטניקה בישראל עבור גלריית הצילום של רועי גרינברג.
נתח את התצלום המצורף והחזר אך ורק אובייקט JSON תקין (ללא markdown וללא הערות) במבנה הבא:

{
  "title": "כותרת קולעת בעברית",
  "title_en": "Fitting Title in English",
  "species_hebrew": "שם המין בעברית (מדויק)",
  "species_latin": "Scientific Latin Name",
  "species_en": "Official English Name",
  "category": "wildlife",
  "description": "תיאור טבעי ומקצועי של הפריים, ההתנהגות והאור (2-3 משפטים בעברית)",
  "description_en": "Professional and evocative description of the scene in English (2-3 sentences)",
  "humorous_description": "משפט משעשע, שנון והומוריסטי בגוף ראשון או מנקודת מבט הומוריסטית של בעל החיים",
  "humorous_description_en": "Witty, humorous English caption capturing the exact same comedic spirit",
  "tags": ["תגית1", "תגית2", "תגית3"],
  "tags_en": ["tag1", "tag2", "tag3"]
}

כללי בדיקה עצמית מחייבים לפני החזרת התשובה (חובה לוודא התאמה מלאה!):
1. זהה את בעל החיים/צמח המדויק (שים לב להבדלים בין מינים נפוצים בישראל, למשל חרדון מצוי מול חרדון צב, מיני עופות דומים וכו').
2. בדוק ששם המין ב-"species_hebrew", "species_en" ו-"species_latin" מתארים בדיוק את אותו מין ביולוגי.
3. בדוק ש-"title", "title_en", "description", "description_en", "humorous_description", "humorous_description_en", והתגיות תואמים ב-100% לאותו מין בדיוק! אסור בשום אופן שיופיע מין אחד ב-"species_hebrew" ומין או חיה אחרת בכותרת או בתיאור.

נתוני צילום נוספים לחילוץ הקשר:
מצלמה: ${exifData?.camera || ''}, עדשה: ${exifData?.lens || ''}, תאריך: ${exifData?.date || ''}.${hintInstruction}`;

      const payload = {
        contents: [{
          parts: [
            { text: prompt },
            { inlineData: { mimeType: 'image/webp', data: base64Data } }
          ]
        }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.2
        }
      };

      try {
        const result = await callGeminiWithFallback(apiKey, payload);
        const rawText = result.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
        const match = rawText.trim().match(/\{[\s\S]*\}/);
        return new Response(match ? match[0] : rawText.trim(), { status: 200, headers: corsHeaders });
      } catch (gemErr) {
        return new Response(JSON.stringify({ error: gemErr.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ייעוץ אוצרות והשוואת תמונות עם Gemini AI (/curate)
    if (url.pathname === '/curate') {
      const apiKey = env.GEMINI_API_KEY;
      if (!apiKey) {
        return new Response(JSON.stringify({ error: 'GEMINI_API_KEY is not configured in Cloudflare Worker Settings' }), { status: 500, headers: corsHeaders });
      }
      const { prompt } = await request.json();
      if (!prompt) {
        return new Response(JSON.stringify({ error: 'Missing prompt' }), { status: 400, headers: corsHeaders });
      }
      try {
        const result = await callGeminiWithFallback(apiKey, {
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.4 }
        });
        const text = result.candidates?.[0]?.content?.parts?.[0]?.text || '';
        return new Response(JSON.stringify({ text }), { status: 200, headers: corsHeaders });
      } catch (gemErr) {
        return new Response(JSON.stringify({ error: gemErr.message }), { status: 500, headers: corsHeaders });
      }
    }

    // העלאת תמונה ל-R2
    const key = url.searchParams.get('key') || request.headers.get('X-File-Name');
    if (!key) {
      return new Response(JSON.stringify({ error: 'Missing file key' }), { status: 400, headers: corsHeaders });
    }

    const contentType = request.headers.get('Content-Type') || 'image/webp';
    await env.MY_BUCKET.put(key, request.body, { httpMetadata: { contentType } });
    const publicUrl = `https://pub-d8a9140bbd28466cb778bf724fb793b0.r2.dev/${key}`;
    return new Response(JSON.stringify({ success: true, key, url: publicUrl }), { status: 200, headers: corsHeaders });
  }
};
