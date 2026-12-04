// netlify/functions/ai-process.js — Netlify Function proxy for AI processing
// Handles address validation, image analysis, metadata extraction via Groq/OpenAI-compatible APIs
// API Key is stored in Netlify environment variables (GROQ_API_KEY or OPENAI_API_KEY), never exposed to browser

export const handler = async (event) => {
  // Handle CORS preflight
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Accept'
      },
      body: ''
    };
  }

  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'Method not allowed' })
    };
  }

  // Parse request body
  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return {
      statusCode: 400,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'Invalid JSON body' })
    };
  }

  const { action, categoryId, input, prompt, model, categoryName, categoryAddress, steps } = body;

  // Validate action
  const validActions = ['validate-address', 'analyze-image', 'extract-metadata', 'verify-content'];
  if (!action || !validActions.includes(action)) {
    return {
      statusCode: 400,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'Invalid action. Valid: validate-address, analyze-image, extract-metadata, verify-content' })
    };
  }

  // Validate input
  if (!input || typeof input !== 'string' || input.trim() === '') {
    return {
      statusCode: 400,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'Input required' })
    };
  }

  // Get API configuration from environment
  const apiKey = process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
  const DEFAULT_ENDPOINT = process.env.AI_ENDPOINT || 'https://api.groq.com/openai/v1/chat/completions';
  // Same default model as the browser side (src/core/ai.js).
  const DEFAULT_MODEL = process.env.AI_MODEL || 'qwen/qwen3.8-27b';

  if (!apiKey) {
    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: 'AI service not configured. Missing API key.' })
    };
  }

  // Determine model and endpoint
  const useEndpoint = process.env.AI_ENDPOINT || DEFAULT_ENDPOINT;
  const useModel = model || process.env.AI_MODEL || DEFAULT_MODEL;

  try {
    // Build system prompt based on action and category
    let systemPrompt;
    let messages;

    if (action === 'validate-address') {
      systemPrompt = buildAddressPrompt(categoryId);
      messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input }
      ];
    } else if (action === 'analyze-image') {
      // Vision analysis: input is base64 image, need full prompt with steps
      systemPrompt = prompt?.trim() || buildVisionSystemPrompt(categoryId);
      
      // Build user content with image + category info + steps
      const stepsText = steps && steps.length > 0
        ? steps.map(s => `- id:"${s.id}", name:"${s.name}", description:"${s.description || '(няма описание)'}"`).join('\n')
        : '(няма дефинирани стъпки)';
      
      const userText = `Категория: "${categoryName || 'неизвестна'}"
categoryAddress: "${categoryAddress || 'не е зададен'}"
Стъпки:
${stepsText}`;
      
      messages = [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${input}` } },
            { type: 'text', text: userText }
          ]
        }
      ];
    } else if (action === 'extract-metadata') {
      systemPrompt = buildMetadataExtractionPrompt(categoryId);
      messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input }
      ];
    } else if (action === 'verify-content') {
      systemPrompt = buildContentVerificationPrompt(categoryId);
      messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input }
      ];
    }

    // If custom prompt provided for non-vision actions, use it (overrides default)
    if (prompt && typeof prompt === 'string' && prompt.trim().length > 0 && action !== 'analyze-image') {
      messages[0].content = prompt.trim();
    }

    // Build request payload
    const payload = {
      model: useModel,
      messages,
      temperature: action === 'analyze-image' ? 0.1 : 0,
      max_tokens: action === 'analyze-image' ? 2048 : 500,
      response_format: action === 'analyze-image' ? { type: 'json_object' } : undefined
    };

    // Call AI API (use the resolved endpoint, not the raw default)
    const response = await fetch(useEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      console.error('AI API error:', response.status, errorData);
      return {
        statusCode: response.status,
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({ 
          error: `AI API error: ${response.status}`,
          details: errorData.error?.message || response.statusText
        })
      };
    }

    const data = await response.json();
    const result = data.choices?.[0]?.message?.content?.trim() || '';

    return {
      statusCode: 200,
      headers: { 
        'Content-Type': 'application/json', 
        'Access-Control-Allow-Origin': '*' 
      },
      body: JSON.stringify({
        success: true,
        result,
        model: useModel,
        action,
        categoryId: categoryId || null,
        usage: data.usage
      })
    };

  } catch (err) {
    console.error('AI processing error:', err);
    return {
      statusCode: 500,
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({ error: err.message || 'Internal server error' })
    };
  }
};

// ============================================================================
// PROMPT BUILDERS (per action, with category-specific defaults)
// ============================================================================

function buildAddressPrompt(categoryId) {
  // Category-specific address prompts could be loaded from DB in future
  // For now, use a comprehensive default
  return `You are an address validator and corrector for Bulgarian and German addresses.
Your task: Correct ANY spelling mistakes in the address, especially street names.

Common errors to fix:
- Missing or wrong letters in street names (e.g., "Schreckenbacherstr." should be "Schreckenbachstraße" or "Schreckenbachstr.")
- "str." or "str" should be "straße" or "str."
- Wrong umlauts or special characters (ä, ö, ü, ß)
- Incorrect postal code format
- Wrong city names or spelling

Return ONLY the corrected full address in this EXACT format:
"StreetName StreetNumber, PostalCode CityName"

Rules:
- Do NOT put postal code before city. Always put street first, then postal code and city.
- If the address is already correct, return it unchanged in the same format.
- Use German formatting for German addresses, Bulgarian for Bulgarian.

Examples:
- "91541 Rothenburg, Schreckenbacherstr. 4" → "Schreckenbachstraße 4, 91541 Rothenburg ob der Tauber"
- "91322 Graefenberg, Jahn 6" → "Jahnstraße 6, 91322 Gräfenberg"
- "ул. Витоша 10, 1000 София" → "ул. Витоша 10, 1000 София"`;
}

function buildImageAnalysisPrompt(categoryId) {
  return `You are an AI image analyzer for watermarked photos.
Analyze the provided image and return a JSON object with:
{
  "hasWatermark": boolean,
  "watermarkPosition": "top-left" | "top-right" | "bottom-left" | "bottom-right" | "center" | "unknown",
  "detectedText": "any visible text in watermark",
  "detectedElements": ["gps", "date", "qr-code", "weather", "number", "category", "step", "description"],
  "imageQuality": "good" | "fair" | "poor",
  "notes": "any observations"
}

Focus on detecting watermark elements and their positions.`;
}

function buildMetadataExtractionPrompt(categoryId) {
  return `You are a metadata extractor for photos.
Extract and return ALL detectable metadata from the image as JSON:
{
  "exif": { "make": "", "model": "", "dateTime": "", "gps": { "lat": 0, "lon": 0, "alt": 0 }, ... },
  "dimensions": { "width": 0, "height": 0 },
  "fileSize": 0,
  "format": "jpeg|png|heic|...",
  "hasWatermark": boolean,
  "watermarkInfo": { "position": "...", "elements": [...] }
}

Extract as much detail as possible from the image data.`;
}

function buildContentVerificationPrompt(categoryId) {
  return `You are a content verifier for categorized photos.
Given the category context and image, verify if the image content matches expectations.

Return JSON:
{
  "matchesCategory": boolean,
  "confidence": 0-100,
  "detectedObjects": ["object1", "object2", ...],
  "sceneDescription": "brief description of what's in the photo",
  "issues": ["any problems detected"],
  "recommendations": ["suggestions for better categorization"]
}

Be specific about what you see and whether it matches the expected category.`;
}

// Vision system prompt (same as browser side for consistency)
function buildVisionSystemPrompt(categoryId) {
  return `Ти си AI анализатор на снимки за документация на аварии/ремонти.
За даденото изображение върни СТРИКТЕН JSON (без markdown, без обяснения извън JSON):

1) WATERMARK: Извлечи водния знак (ако има). Запази суровия оригинален текст.
   Нормализирай: date → "YYYY-MM-DD", time → "HH:MM" (поддържай немски формати
   като DD.MM.YYYY, DD.MM.YY HH:MM:SS и др.). Извлечи city и address.
   Ако няма воден знак → present:false.

2) CONTENT: Опиши сцената КРАТКО на БЪЛГАРСКИ. Изброи откритите елементи
   (изкоп, скъсан кабел, наранена тръба, свързани елементи...).

3) STEP MATCHES: За всяка стъпка от списъка сравни съдържанието с нейното
   "description" (очаквано съдържание). Върни verdict: "match"|"partial"|"no-match",
   confidence 0-100, matched[] (кое точно съвпада), missing[] (кое липсва), reason (кратко,
   на български). Бъди строг: "скъсан кабел" НЕ е "свързан кабел".

4) ADDRESS CHECK: Сравни адреса от водния знак с categoryAddress. Разпознай
   един и същ адрес в различни формати/езици (Hauptstr.=Hauptstraße). Върни
   verdict: "same"|"different"|"unknown" + note.

Съдържанието е ВОДЕЩО. Адресът и времето са допълнителни проверки.`;
}