# BugDex

Folder layout (must be exactly like this in your GitHub repository):
```
public/index.html
server.js
package.json
README.md
```

## What the server does
- Serves the game.
- Sends scans and market searches to an AI service (Groq, Claude or Gemini).
- Accounts (username + password), saved progress, friends and live friend matches.

## Settings on Render (Environment tab)
| Name | What | Needed? |
|---|---|---|
| `AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL` | Your Groq key and model (see below) | for scanning |
| `DATABASE_URL` | Free Neon database address (see below) | **yes, for accounts** |
| `SESSION_SECRET` | Any long random text, 30+ characters. Keep it private. | **yes** |
| `PROVIDER`, `DAILY_LIMIT` | Optional | no |

Groq values: `AI_BASE_URL` = `https://api.groq.com/openai/v1`, `AI_MODEL` = `meta-llama/llama-4-scout-17b-16e-instruct`.
Claude: `ANTHROPIC_API_KEY` (+ optional `MODEL`). Gemini: `GEMINI_API_KEY`.

## Free database (so accounts are not forgotten)
Render's free server forgets everything whenever it restarts or sleeps, so accounts need a database outside it.
1. Go to neon.tech and sign up (free, no card).
2. Create a project. Copy the **connection string** (starts with `postgresql://`).
3. In Render, add it as `DATABASE_URL`. Also add `SESSION_SECRET`.
4. Deploy. The table is created automatically.

## Check it works
Open `https://YOUR-SITE.onrender.com/api/status`:
- `"database":"ok"` means accounts will be kept.
- `"database":"memory only..."` means `DATABASE_URL` is missing, so accounts vanish on restart.
- `"database":"ERROR..."` means the address is wrong. Copy it again from Neon.
Then open `/api/test`: you should see `{"ok":true}` (that checks the AI key).

## Good to know
- There is no email, so a forgotten password cannot be recovered.
- Live matches need both players to have the game open at the same time.
- Progress made while logged out is lost when the game closes. Creating an account keeps it.
