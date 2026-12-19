/* assistant/providers.js - the known OpenAI-compatible providers: picking one
 * fills the base URL. One list for Admin › Assistant (admin.js) and the app's
 * ⚙ (assistant.js); "Other" leaves the base URL as it is. */
window.ASSISTANT_PROVIDERS = [
    [ 'OpenAI',        'https://api.openai.com/v1' ],
    [ 'OpenRouter',    'https://openrouter.ai/api/v1' ],
    [ 'Google Gemini', 'https://generativelanguage.googleapis.com/v1beta/openai' ],
    [ 'Anthropic',     'https://api.anthropic.com/v1' ],
    [ 'Mistral',       'https://api.mistral.ai/v1' ],
    [ 'Groq',          'https://api.groq.com/openai/v1' ],
    [ 'DeepSeek',      'https://api.deepseek.com/v1' ],
    [ 'Other',         '' ]
];
