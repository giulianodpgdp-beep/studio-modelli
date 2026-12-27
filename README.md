# Model Studio

App personale: crea personaggi, abbina una voce e genera foto e video con i prodotti.

- `index.html`, `app.js`, `style.css`: l'app, pubblicata con GitHub Pages
- `supabase/functions/studio/index.ts`: il motore, su Supabase Edge Functions

Le chiavi e il codice di accesso stanno solo nei Secrets di Supabase:
`STUDIO_CODE` (almeno 12 caratteri), `HF_API_KEY`, `ELEVENLABS_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` (Nano Banana) e, facoltativa, `OPENAI_API_KEY`.
