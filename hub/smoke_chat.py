"""Browser test of the hub's AI chat (hub/src/tutor/chat.js), with the three providers' APIs mocked.

    python hub/build_hub.py && python hub/build_hub.py --target web && python hub/smoke_chat.py
    python hub/smoke_chat.py --shots /tmp/chat-shots      # also save screenshots of the open panel
    python hub/smoke_chat.py --live-cors                  # also one REAL request per provider with a fake key

Needs Playwright with Chromium. Every call to api.anthropic.com, api.openai.com and
generativelanguage.googleapis.com is answered by page.route with a canned streamed (SSE) answer or a 401,
so no key and no network are needed.

The main case runs for both builds (the single file opened from disk, file://, and the website, hub/dist on
a local port), at 1280px and 390px, in light and dark mode, with an Anthropic key: it asks a question on a
unit page and checks the streamed Markdown (code block, no HTML injection, no thinking text), the usage and
cost line, history after a reload, the request (headers, model, stream, the two system blocks with
cache_control on the second, the whole unit in block 2: its last slide, README, HINTS and a quiz answer),
a follow-up turn, a 401 error, the key test button, "what the AI sees", and the home page context.

The provider case runs once per build for OpenAI and for Gemini: their own request shape (Responses API
with instructions, input and store: false; generateContent with systemInstruction and user/model roles),
streaming, Gemini thought parts left out, cached tokens in the usage line, a follow-up turn, a 401 that
names the provider, that each key goes only to its own provider, and a custom model id.

--live-cors sends one request per provider to the real API from the file:// page with a made-up key. It
costs nothing and proves only that the browser lets a file:// page (Origin null) reach each API: the
answer must be the API's own 401 or 400, not a network failure.
"""
from __future__ import annotations

import argparse
import functools
import http.server
import json
import re
import sys
import threading
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
IGNORE = re.compile(r"youtube|ytimg|googlevideo|doubleclick|fonts\.g|Failed to load resource|ERR_|net::", re.I)
UNIT = "14"
LAB = "labs/14-tool-use"
KEYS = {"anthropic": "sk-ant-test-not-a-real-key", "openai": "sk-test-openai-not-real", "gemini": "AIza-test-gemini-not-real"}
HOSTS = {"anthropic": "api.anthropic.com", "openai": "api.openai.com", "gemini": "generativelanguage.googleapis.com"}
ANSWER = [
    "## שלום מה-mock\n\n",
    "זו תשובה עם **הדגשה** ועם `run_tool` בתוך משפט על tool use.\n\n",
    "```python\nprint(\"hi\")\n```\n\n",
    "- פריט ראשון\n- פריט שני\n\n",
    "<script>window.pwned=1</script> <img src=x onerror=\"window.pwned=2\"> [link](javascript:alert(1))",
]
CORS = {"access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, OPTIONS"}


def frames(events: list) -> str:
    return "".join((f"event: {name}\n" if name else "") + f"data: {json.dumps(d, ensure_ascii=False)}\n\n" for name, d in events)


def sse(provider: str, answer: list[str]) -> str:
    if provider == "openai":
        ev = [("response.created", {"type": "response.created", "response": {"id": "resp_mock", "status": "in_progress", "usage": None}}),
              ("response.output_item.added", {"type": "response.output_item.added", "output_index": 0, "item": {"type": "reasoning", "summary": []}})]
        ev += [("response.output_text.delta", {"type": "response.output_text.delta", "output_index": 1, "content_index": 0, "delta": t}) for t in answer]
        ev += [("response.completed", {"type": "response.completed", "response": {"id": "resp_mock", "status": "completed",
                "usage": {"input_tokens": 41200, "input_tokens_details": {"cached_tokens": 40960, "cache_write_tokens": 0},
                          "output_tokens": 85, "output_tokens_details": {"reasoning_tokens": 20}, "total_tokens": 41285}}})]
        return frames(ev)
    if provider == "gemini":
        ev = [(None, {"candidates": [{"content": {"role": "model", "parts": [{"text": "SECRET-THINKING", "thought": True}]}}]})]
        ev += [(None, {"candidates": [{"content": {"role": "model", "parts": [{"text": t}]}}]}) for t in answer]
        ev += [(None, {"candidates": [{"content": {"role": "model", "parts": [{"text": ""}]}, "finishReason": "STOP"}],
                       "usageMetadata": {"promptTokenCount": 41200, "cachedContentTokenCount": 40000, "candidatesTokenCount": 85,
                                         "thoughtsTokenCount": 30, "totalTokenCount": 41315}})]
        return frames(ev)
    ev = [("message_start", {"type": "message_start", "message": {"id": "msg_mock", "type": "message", "role": "assistant",
            "model": "claude-sonnet-5-5", "content": [], "stop_reason": None,
            "usage": {"input_tokens": 120, "cache_creation_input_tokens": 41000, "cache_read_input_tokens": 0, "output_tokens": 1}}}),
          ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": ""}}),
          ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "SECRET-THINKING"}}),
          ("content_block_stop", {"type": "content_block_stop", "index": 0}),
          ("ping", {"type": "ping"}),
          ("content_block_start", {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}})]
    ev += [("content_block_delta", {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": t}}) for t in answer]
    ev += [("content_block_stop", {"type": "content_block_stop", "index": 1}),
           ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 85}}),
           ("message_stop", {"type": "message_stop"})]
    return frames(ev)


def plain_reply(provider: str) -> dict:
    """The non-streamed answer to the key test button."""
    if provider == "openai":
        return {"id": "resp_t", "status": "completed", "output": [{"type": "message", "content": [{"type": "output_text", "text": "pong"}]}],
                "usage": {"input_tokens": 8, "output_tokens": 2}}
    if provider == "gemini":
        return {"candidates": [{"content": {"role": "model", "parts": [{"text": "pong"}]}}], "usageMetadata": {"promptTokenCount": 8, "candidatesTokenCount": 2}}
    return {"type": "message", "content": [{"type": "text", "text": "pong"}], "usage": {"input_tokens": 8, "output_tokens": 2}}


def error_body(provider: str) -> dict:
    if provider == "openai":
        return {"error": {"message": "Incorrect API key provided", "type": "invalid_request_error", "code": "invalid_api_key"}}
    if provider == "gemini":
        return {"error": {"code": 401, "message": "API key not valid.", "status": "UNAUTHENTICATED"}}
    return {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}


def serve(directory: Path) -> tuple[http.server.ThreadingHTTPServer, str]:
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args) -> None:
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(directory)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}/"


def readme_heading(path: str) -> str:
    for line in (ROOT / path).read_text(encoding="utf-8").splitlines():
        if line.startswith("# "):
            return line
    raise SystemExit(f"no heading in {path}")


def open_panel(page) -> None:
    """Open the chat panel and wait until its slide-in has finished (screenshots taken mid-way look shifted)."""
    if not page.locator("#ai-panel.open").count():
        page.click("#ai-fab")
    page.wait_for_function("document.getElementById('ai-panel').getBoundingClientRect().left === 0")


class Mock:
    """page.route handlers for the three APIs; records every request."""

    def __init__(self, page) -> None:
        self.status = 200
        self.calls: list[dict] = []
        for p, host in HOSTS.items():
            page.route(re.compile(rf"^https://{re.escape(host)}/"), functools.partial(self.handle, p))
        page.route(re.compile(r"^https?://(?!127\.0\.0\.1|" + "|".join(re.escape(h) for h in HOSTS.values()) + ")"), lambda r: r.abort())

    def handle(self, provider: str, route) -> None:
        req = route.request
        if req.method == "OPTIONS":
            return route.fulfill(status=204, headers=CORS)
        body = json.loads(req.post_data or "{}")
        self.calls.append({"provider": provider, "url": req.url, "headers": req.headers, "body": body})
        if self.status == 401:
            return route.fulfill(status=401, headers={**CORS, "content-type": "application/json"}, body=json.dumps(error_body(provider)))
        streaming = "alt=sse" in req.url if provider == "gemini" else body.get("stream")
        if not streaming:
            return route.fulfill(status=200, headers={**CORS, "content-type": "application/json"}, body=json.dumps(plain_reply(provider)))
        return route.fulfill(status=200, headers={**CORS, "content-type": "text/event-stream"}, body=sse(provider, ANSWER))


def new_page(p, width: int, scheme: str, fail):
    browser = p.chromium.launch()
    ctx = browser.new_context(viewport={"width": width, "height": 844 if width < 600 else 900}, color_scheme=scheme)
    page = ctx.new_page()
    page.on("pageerror", lambda e: fail(f"page error: {e}"))
    page.on("console", lambda m: m.type == "error" and not IGNORE.search(m.text) and fail(f"console: {m.text}"))
    return browser, page


def set_key(page, provider: str, model: str | None = None, custom: str = "") -> None:
    """Open the settings, type the provider's key, choose a model, save, close."""
    page.click("#ai-gear") if page.locator("#ai-panel.open").count() else page.click("#ai-settings-btn")
    page.fill(f"#ai-key-{provider}", KEYS[provider])
    page.check("#ai-remember")
    if model:
        page.select_option("#ai-model", model)
        if custom:
            page.fill("#ai-custom", custom)
    page.click("#ai-save")
    page.click("#ai-set-close")


def ask(page, text: str, n_meta: int) -> None:
    page.fill("#ai-input", text)
    page.press("#ai-input", "Enter")
    page.wait_for_function(f"document.querySelectorAll('.ai-m.asst .ai-meta').length >= {n_meta}", timeout=15000)


def check_answer(page, fail) -> str:
    asst = page.locator(".ai-m.asst").last
    text = asst.inner_text()
    if "שלום מה-mock" not in text: fail(f"streamed Hebrew text not rendered: {text[:300]!r}")
    if "SECRET-THINKING" in text: fail("thinking text rendered")
    if 'print("hi")' not in asst.locator(".ai-code pre code").first.inner_text(): fail("code fence not rendered as code")
    if asst.locator("strong").count() < 1: fail("bold not rendered")
    if "<script>window.pwned=1</script>" not in text: fail("<script> from the model not shown as text")
    if page.evaluate("window.pwned") is not None: fail("HTML from the model was executed")
    if asst.locator("script, img").count(): fail("raw HTML element injected")
    if asst.locator("a[href^='javascript']").count(): fail("javascript: link rendered")
    return asst.locator(".ai-meta").inner_text()


def check_unit_context(page, text: str, fail) -> None:
    """The whole unit must be in the system prompt: last slide, README, HINTS, quiz answers; no HTML."""
    js = lambda part: page.evaluate(f"""(() => {{ const t = document.createElement('template'); t.innerHTML = window.LESSONS['{UNIT}'].slides.at(-1).{part}; return t.content.textContent.replace(/\\s+/g,' ').trim(); }})()""")
    if js("title") not in text: fail("context lacks the last slide's title")
    if js("html").split(" ")[0] not in text: fail("context lacks the last slide's text")
    if readme_heading(f"{LAB}/README.md") not in text: fail("context lacks the README")
    if "רמזים למעבדה 14" not in text or "רמז 3" not in text: fail("context lacks HINTS")
    if "✔ התשובה הנכונה (למדריך בלבד)" not in text: fail("context lacks the quiz answer marker")
    if "<p>" in text or "<code>" in text: fail("context still holds HTML tags")


def check_brief(text: str, fail) -> None:
    if "Acme" not in text or "M1 · Midterm: Acme Knowledge Assistant" not in text: fail("context lacks the brief or the syllabus")


def run_case(p, start: str, label: str, width: int, scheme: str, shots: Path | None, problems: list[str]) -> None:
    where = f"{label} {width}px {scheme}"
    fail = lambda msg: problems.append(f"{where}: {msg}")
    browser, page = new_page(p, width, scheme, fail)
    mock = Mock(page)

    page.goto(f"{start}#l{UNIT}s3")      # a unit page, on its third slide
    page.wait_for_selector(".slide")
    page.click("#next"); page.click("#next")
    open_panel(page)
    page.wait_for_selector("#ai-panel.open [data-open-settings]")
    page.click("#ai-panel [data-open-settings]")
    page.fill("#ai-key-anthropic", KEYS["anthropic"])
    page.check("#ai-remember")
    page.click("#ai-save")
    page.click("#ai-set-close")
    ask(page, "מה ההבדל בין tool לבין function calling?", 1)
    meta = check_answer(page, fail)
    if "הערכה" not in meta or "$" not in meta or "נכתבו ל-" not in meta: fail(f"usage/cost line missing: {meta!r}")
    if shots:
        page.screenshot(path=str(shots / f"{label}-{width}-{scheme}.png"))

    calls = mock.calls
    if not calls: fail("no API request captured")
    else:
        hd, body = calls[0]["headers"], calls[0]["body"]
        want = {"x-api-key": KEYS["anthropic"], "anthropic-version": "2023-06-01", "content-type": "application/json", "anthropic-dangerous-direct-browser-access": "true"}
        for k, v in want.items():
            if hd.get(k) != v: fail(f"header {k} = {hd.get(k)!r}")
        if body.get("model") != "claude-sonnet-5-5": fail(f"model {body.get('model')}")
        if body.get("stream") is not True: fail("stream not true")
        if body.get("max_tokens") != 4096: fail("max_tokens")
        sysb = body.get("system") or []
        if len(sysb) != 2: fail(f"system has {len(sysb)} blocks")
        else:
            if "cache_control" in sysb[0]: fail("cache_control on block 1")
            if sysb[1].get("cache_control") != {"type": "ephemeral"}: fail("no cache_control on block 2")
            check_brief(sysb[0]["text"], fail)
            check_unit_context(page, sysb[1]["text"], fail)
        msgs = body.get("messages") or []
        if len(msgs) != 1 or msgs[0]["role"] != "user": fail(f"messages: {msgs!r}"[:200])
        elif not msgs[0]["content"].startswith("[מיקום הלומד") or "שקופית 3 מתוך" not in msgs[0]["content"] or "תחנה 3" not in msgs[0]["content"]:
            fail(f"where-note wrong: {msgs[0]['content'][:200]!r}")

    page.reload()                         # history survives a reload, and the follow-up carries it
    page.wait_for_selector(".slide")
    open_panel(page)
    page.wait_for_selector("#ai-panel.open .ai-m.user")
    if "מה ההבדל" not in page.locator(".ai-m.user").first.inner_text(): fail("history lost after reload")
    if page.locator(".ai-m.asst .ai-code").count() != 1: fail("answer not restored after reload")
    ask(page, "ועוד שאלה", 2)
    if len(calls) >= 2:
        m2 = calls[1]["body"]["messages"]
        if [m["role"] for m in m2] != ["user", "assistant", "user"]: fail(f"follow-up roles {[m['role'] for m in m2]}")
        elif "שלום מה-mock" not in m2[1]["content"]: fail("follow-up lacks the previous answer")
    mock.status = 401                     # a 401 shows a readable Hebrew error
    page.fill("#ai-input", "שאלה עם מפתח שגוי")
    page.press("#ai-input", "Enter")
    page.wait_for_selector(".ai-m.err", timeout=15000)
    err = page.locator(".ai-m.err").last.inner_text()
    if "401" not in err or "Anthropic" not in err or "לא התקבל" not in err: fail(f"401 error text: {err!r}")
    if shots and width < 600:
        page.screenshot(path=str(shots / f"{label}-{width}-{scheme}-error.png"))
    page.click("#ai-gear")                 # the key test button
    row = "fieldset[data-p=anthropic]"
    page.click(f"{row} .ai-key-test")
    page.wait_for_function(f"document.querySelector('{row} .ai-res').textContent.includes('401')", timeout=15000)
    mock.status = 200
    page.click(f"{row} .ai-key-test")
    page.wait_for_function(f"document.querySelector('{row} .ai-res').textContent.includes('עובד')", timeout=15000)
    t = calls[-1]["body"]
    if t.get("model") != "claude-haiku-5-5" or t.get("max_tokens") != 16 or t.get("stream"): fail(f"test-key request {t}")
    if shots and scheme == "light":
        page.screenshot(path=str(shots / f"{label}-{width}-{scheme}-settings.png"))
    page.click("#ai-set-close")
    page.click("#ai-sees summary")         # "what the AI sees"
    page.wait_for_selector("#ai-view-ctx")
    page.click("#ai-view-ctx")
    page.wait_for_function("document.querySelector('.ai-ctx-text').value.length > 20000")
    page.keyboard.press("Escape")
    page.goto(f"{start}#home")             # the home page: block 2 lists all units with goals
    page.wait_for_selector("#pg-save")
    open_panel(page)
    n0 = len(calls)
    ask(page, "מאיפה להתחיל?", 1)
    if len(calls) > n0:
        hb = calls[-1]["body"]["system"][1]["text"]
        if "הלומד בדף הבית" not in hb or "F3 · Final: Job Agent, Production Edition" not in hb: fail("home context lacks the unit list")
        if hb.count("  - ") < 33: fail("home context lacks the goals")
    else:
        fail("no request from the home page")
    browser.close()


def provider_case(p, start: str, label: str, provider: str, shots: Path | None, problems: list[str]) -> None:
    where = f"{label} {provider}"
    fail = lambda msg: problems.append(f"{where}: {msg}")
    browser, page = new_page(p, 1280, "light", fail)
    mock = Mock(page)
    model = {"openai": "gpt-6.2-sol", "gemini": "gemini-3.8-flash"}[provider]
    page.goto(f"{start}#l{UNIT}s5")
    page.wait_for_selector(".station")
    page.click("#ai-settings-btn")         # an Anthropic key too: it must not be sent to the other provider
    page.fill("#ai-key-anthropic", KEYS["anthropic"])
    page.click("#ai-save"); page.click("#ai-set-close")
    open_panel(page)
    set_key(page, provider, f"{provider}:{model}")
    ask(page, "איך בודקים את התרגיל הראשון?", 1)
    meta = check_answer(page, fail)
    if "מה-" not in meta or "הערכה" not in meta: fail(f"usage line lacks cached tokens or cost: {meta!r}")
    if shots:
        page.screenshot(path=str(shots / f"{label}-{provider}.png"))
    calls = [c for c in mock.calls if c["provider"] != "anthropic"]
    if any(c["provider"] == "anthropic" for c in mock.calls): fail("a request went to Anthropic")
    if not calls:
        fail("no request captured"); browser.close(); return
    c = calls[0]
    flat = json.dumps(c["headers"]) + c["url"]
    if KEYS["anthropic"] in flat: fail("the Anthropic key was sent to another provider")
    if provider == "openai":
        if c["url"] != "https://api.openai.com/v1/responses": fail(f"url {c['url']}")
        if c["headers"].get("authorization") != "Bearer " + KEYS["openai"]: fail("authorization header")
        b = c["body"]
        if b.get("model") != model or b.get("stream") is not True or b.get("store") is not False or b.get("max_output_tokens") != 4096:
            fail(f"body fields {({k: b.get(k) for k in ('model', 'stream', 'store', 'max_output_tokens')})}")
        check_brief(b.get("instructions", ""), fail)
        check_unit_context(page, b.get("instructions", ""), fail)
        msgs = b.get("input") or []
        if len(msgs) != 1 or msgs[0]["role"] != "user" or not msgs[0]["content"].startswith("[מיקום הלומד"): fail(f"input {str(msgs)[:200]}")
    else:
        if not c["url"].startswith(f"https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse"): fail(f"url {c['url']}")
        if c["headers"].get("x-goog-api-key") != KEYS["gemini"]: fail("x-goog-api-key header")
        if "key=" in c["url"]: fail("key in the URL")
        b = c["body"]
        si = "".join(x.get("text", "") for x in (b.get("systemInstruction") or {}).get("parts", []))
        check_brief(si, fail)
        check_unit_context(page, si, fail)
        if (b.get("generationConfig") or {}).get("maxOutputTokens") != 4096: fail("maxOutputTokens")
        cs = b.get("contents") or []
        if len(cs) != 1 or cs[0]["role"] != "user" or not cs[0]["parts"][0]["text"].startswith("[מיקום הלומד"): fail(f"contents {str(cs)[:200]}")
    ask(page, "ועוד שאלה", 2)              # follow-up: the previous answer in the provider's own role name
    if len(calls := [c for c in mock.calls if c["provider"] == provider]) >= 2:
        b = calls[1]["body"]
        roles = [m["role"] for m in (b.get("input") if provider == "openai" else b.get("contents")) or []]
        want = ["user", "assistant", "user"] if provider == "openai" else ["user", "model", "user"]
        if roles != want: fail(f"follow-up roles {roles}")
    mock.status = 401
    page.fill("#ai-input", "שאלה עם מפתח שגוי")
    page.press("#ai-input", "Enter")
    page.wait_for_selector(".ai-m.err", timeout=15000)
    err = page.locator(".ai-m.err").last.inner_text()
    name = {"openai": "OpenAI", "gemini": "Google Gemini"}[provider]
    if "401" not in err or name not in err: fail(f"401 error text: {err!r}")
    mock.status = 200
    page.click("#ai-gear")                 # the key test button for this provider
    row = f"fieldset[data-p={provider}]"
    page.click(f"{row} .ai-key-test")
    page.wait_for_function(f"document.querySelector('{row} .ai-res').textContent.includes('עובד')", timeout=15000)
    t = [c for c in mock.calls if c["provider"] == provider][-1]
    if provider == "openai" and (t["body"].get("model") != "gpt-6-luna" or t["body"].get("stream")): fail(f"test-key request {t['body']}")
    if provider == "gemini" and (":generateContent" not in t["url"] or "gemini-3.5-flash-lite" not in t["url"]): fail(f"test-key url {t['url']}")
    page.select_option("#ai-model", f"{provider}:*")      # a custom model id
    page.fill("#ai-custom", "my-new-model-x")
    page.click("#ai-save"); page.click("#ai-set-close")
    ask(page, "שאלה עם מודל מותאם", 3)
    t = [c for c in mock.calls if c["provider"] == provider][-1]
    if "my-new-model-x" not in (t["url"] + json.dumps(t["body"])): fail("custom model id not used")
    if "לא ידועה" not in page.locator(".ai-m.asst .ai-meta").last.inner_text(): fail("custom model shows a cost estimate")
    browser.close()


def live_cors(p, start: str, problems: list[str]) -> None:
    try:   # the full Chromium reads the system certificate store (needed behind a TLS-inspecting proxy)
        browser = p.chromium.launch(channel="chromium")
    except Exception:
        browser = p.chromium.launch()
    page = browser.new_page()
    page.goto(f"{start}#l{UNIT}s1")
    page.wait_for_selector(".station")
    page.click("#ai-settings-btn")
    for provider in HOSTS:
        row = f"fieldset[data-p={provider}]"
        page.fill(f"#ai-key-{provider}", "made-up-key-for-a-cors-check-" + provider)
        page.click(f"{row} .ai-key-test")
        page.wait_for_function(f"(() => {{ const t = document.querySelector('{row} .ai-res').textContent; return t && !t.includes('בודק'); }})()", timeout=30000)
        res = page.locator(f"{row} .ai-res").inner_text()
        print(f"live CORS check, {provider}, from {start.split(':')[0]}: {res}")
        if not re.search(r"\b(401|400|403)\b", res):
            problems.append(f"live CORS {provider}: expected the API's own error, got {res!r}")
    browser.close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--shots", default="", help="directory for screenshots of the open panel")
    ap.add_argument("--live-cors", action="store_true", help="one real request per provider with a fake key, from the file:// page")
    a = ap.parse_args()
    from playwright.sync_api import sync_playwright
    single = HERE / "course-hub.html"
    if not single.exists() or not (HERE / "dist" / "index.html").exists():
        sys.exit("build first: python hub/build_hub.py && python hub/build_hub.py --target web")
    shots = Path(a.shots) if a.shots else None
    if shots:
        shots.mkdir(parents=True, exist_ok=True)
    srv, base = serve(HERE / "dist")
    problems: list[str] = []
    cases = 0
    with sync_playwright() as p:
        for label, start in (("single", single.as_uri()), ("web", base)):
            for width in (1280, 390):
                for scheme in ("light", "dark"):
                    run_case(p, start, label, width, scheme, shots, problems)
                    cases += 1
            for provider in ("openai", "gemini"):
                provider_case(p, start, label, provider, shots, problems)
                cases += 1
        if a.live_cors:
            live_cors(p, single.as_uri(), problems)
    srv.shutdown()
    print(f"{cases} chat cases (2 builds: Anthropic at 2 widths x 2 color schemes, then OpenAI and Gemini)")
    for pr in problems:
        print("  PROBLEM", pr)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
