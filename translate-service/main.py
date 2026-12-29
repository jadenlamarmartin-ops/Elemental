"""
ELEMENTAL — live chat translation service (DeepL proxy)
=======================================================
A small, secure backend endpoint for the game. The frontend game chat POSTs:

    POST /translate
    { "text": "Hello, world!", "target_lang": "DE" }        (single text)
    { "texts": ["Hello", "How are you?"], "target_lang": "DE" }  (batch, for UI translation)

and receives:

    { "translations": [ { "text": "Hallo, Welt!", "detected_source_lang": "EN" } ] }

SECURITY: the DeepL API key is read from the DEEPL_API_KEY ENVIRONMENT
VARIABLE — it is never hardcoded and never shipped to the browser. The game
server proxies /api/translate → this service, so the browser only ever talks
to your own origin.

DEPLOY (Railway): create a service from this folder. Railway injects $PORT;
set DEEPL_API_KEY in the service's Variables tab. requirements.txt installs
FastAPI + uvicorn + the official deepl library.

DeepL target languages (API v2): AR, BG, CS, DA, DE, EL, EN-US, EN-GB, ES
(ES-419 for Latin American Spanish), ET, FI, FR, HU, ID, IT, JA, KO, LT, LV,
NB, NL, PL, PT-BR, PT-PT, RO, RU, SK, SL, SV, TH, TR, UK, VI, ZH-HANS,
ZH-HANT. Two-letter codes (ES, DE, ZH…) are accepted too and map to the
default variant.
"""
import os
from typing import List, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
import deepl

DEEPL_API_KEY = os.environ.get("DEEPL_API_KEY", "").strip()
if not DEEPL_API_KEY:
    print("[translate] WARNING: DEEPL_API_KEY is not set — /translate answers 503 "
          "until the variable is configured (see .env.example)")

app = FastAPI(title="Elemental Translate", version="1.0.0")


class TranslateIn(BaseModel):
    texts: Optional[List[str]] = None
    text: Optional[str] = None
    target_lang: str = Field(default="EN-US")


@app.get("/")
def root():
    return {"service": "elemental-translate", "ok": True, "deepl_configured": bool(DEEPL_API_KEY)}


@app.get("/health")
def health():
    return {"ok": True, "deepl_configured": bool(DEEPL_API_KEY)}


@app.post("/translate")
def translate(body: TranslateIn):
    texts = body.texts if body.texts else ([body.text] if body.text else None)
    if not texts or not (1 <= len(texts) <= 50):
        raise HTTPException(status_code=400, detail="provide 'text' (str) or 'texts' (1..50 strings)")
    texts = [t[:1200] for t in texts if isinstance(t, str) and t.strip()]
    if not texts:
        raise HTTPException(status_code=400, detail="no non-empty text supplied")
    if not DEEPL_API_KEY:
        raise HTTPException(status_code=503, detail="DEEPL_API_KEY is not configured on this service")

    target = body.target_lang.strip().upper() or "EN-US"
    try:
        # The official client — exactly the documented usage. A key ending in
        # ':fx' (free plan) is auto-detected and routed to api-free.deepl.com.
        client = deepl.DeepLClient(DEEPL_API_KEY)
        result = client.translate_text(texts, target_lang=target)
        return {
            "translations": [
                {"text": r.text, "detected_source_lang": getattr(r, "detected_source_lang", None)}
                for r in result
            ]
        }
    except deepl.AuthorizationException:
        raise HTTPException(status_code=401, detail="DeepL rejected the API key — check DEEPL_API_KEY")
    except deepl.TooManyRequestsException:
        raise HTTPException(status_code=429, detail="DeepL rate limit reached — retry shortly")
    except deepl.DeepLException as e:
        raise HTTPException(status_code=502, detail=f"DeepL error: {e}")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=f"invalid target_lang '{target}': {e}")
