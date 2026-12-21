"""Exercise the actual chat components with intercepted local fixture downloads. Run from repo root."""

from playwright.sync_api import expect, sync_playwright
from pathlib import Path
import re, urllib.parse, sys, json, os, subprocess, tempfile

tmp = tempfile.TemporaryDirectory()
root = Path(tmp.name)
subprocess.run(
    [sys.executable, str(Path(__file__).with_name("preview_fixtures.py")), str(root)],
    check=True,
)

files = {
    p.name: p.read_bytes()
    for p in root.iterdir()
    if p.is_file() and p.name != "pv-locked.pdf"
}
files.update(
    {
        "pencarian.txt": "\n".join(
            f"Pesanan {i:04d}" + (" Medan" if i == 500 else "")
            for i in range(1, 901)
        ).encode(),
        "empty.txt": b"",
        "invalid.xlsx": b"blah",
        "broken.pdf": b"%PDF-foo",
        "locked.pdf": (root / "pv-locked.pdf").read_bytes(),
        "hostile.md": b'<img src="https://blocked.invalid/pic" onerror="alert(1)"> [remote](https://example.org) [bad](/tmp/file.pdf)',
        "denied.txt": b"secret",
        "offline.txt": b"offline",
        "huge.txt": b"x" * 2200000,
    }
)
shell = Path("public/index.html").read_text().replace("/app.js", "/test.js")
csp = re.search('const CSP = "([^"]+)', Path("src/panel.ts").read_text())[1]
js = """import {render,h} from '/vendor/preact.js';import {Markdown} from '/js/markdown.js';import {Turn} from '/js/thread.js';
render([h(Turn,{turn:{prompt:{files:['/upload/u/attach.docx','/upload/u/sample.png'],at:Date.now()},history:[],notes:[]}}), h(Markdown,{conversationId:'test',text:TEXT})],document.querySelector('#root'))"""
errors = []
requests = []


def serve(r):
    u = urllib.parse.urlparse(r.request.url)
    path = u.path
    if u.hostname != "localhost":
        errors.append("external " + u.hostname)
        return r.abort()
    if path == "/":
        r.fulfill(
            body=shell,
            content_type="text/html",
            headers={"Content-Security-Policy": csp},
        )
    elif path == "/test.js":
        r.fulfill(
            body=js.replace(
                "TEXT",
                json.dumps("  ".join("[" + k + "](/tmp/" + k + ")" for k in files)),
            ),
            content_type="text/javascript",
        )
    elif path.startswith("/api/"):
        name = urllib.parse.parse_qs(u.query).get("path", [path])[0].split("/")[-1]
        requests.append(name)
        if name == "offline.txt" and requests.count(name) % 2:
            return r.abort()
        r.fulfill(
            body=files[
                {"attach.docx": "laporan.docx", "sample.png": "cabang.png"}.get(
                    name, name
                )
            ],
            status=403 if name == "denied.txt" else 200,
            content_type="application/octet-stream",
        )
    else:
        r.fulfill(path="public" + path)


with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.getenv("CHROMIUM"))
    p = b.new_page()
    p.set_default_timeout(18000)
    p.on("pageerror", lambda e: errors.append(str(e)))
    media = p.evaluate(
        """async()=>{const c=document.createElement('canvas');c.width=640;c.height=360;const ctx=c.getContext('2d');ctx.fillStyle='#374768';ctx.fillRect(0,0,640,360);ctx.fillStyle='white';ctx.font='42px sans-serif';ctx.fillText('Media test',200,192);
 const rec=new MediaRecorder(c.captureStream(10),{mimeType:'video/webm;codecs=vp8'});let chunks=[];rec.ondataavailable=e=>chunks.push(e.data);rec.start();for(let i=0;i<12;i++){ctx.fillRect(10*i,10,10,10);await new Promise(r=>setTimeout(r,100))}rec.stop();await new Promise(r=>rec.onstop=r);return [c.toDataURL().split(',')[1],Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))]}"""
    )
    files["demo.webm"] = bytes(media[1])
    p.route("**/*", serve)
    p.add_init_script("""const fetchFile = window.fetch;
        window.fetch = async (...args) => {
            const response = await fetchFile(...args);
            if (response.url.includes("sample.png") && !window.resumeThumbnail)
                await new Promise(resolve => window.resumeThumbnail = resolve);
            return response;
        }""")
    p.goto("http://localhost/", wait_until="networkidle")
    p.wait_for_function("!!window.resumeThumbnail")
    thumb = p.locator(".msg-thumb")
    assert thumb.is_disabled()
    thumb.evaluate("e => e.click()")
    assert not p.locator("dialog[open]").count()
    p.evaluate("window.resumeThumbnail()")
    thumb.locator("img").wait_for()
    assert requests == ["sample.png"]
    for width, mode in [(1100, "light"), (390, "dark"), (780, "light")]:
        p.set_viewport_size({"width": width, "height": 720})
        p.evaluate("(m)=>document.documentElement.dataset.mode=m", mode)
        for name in list(files) + ["attach.docx", "sample.png"]:
            if width == 780 and name not in [
                "presentasi.pptx",
                "ringkasan.pdf",
                "cabang.xlsx",
                "laporan.docx",
            ]:
                continue
            p.get_by_label("View " + name, exact=True).click()
            dlg = p.locator("dialog[open]").last
            dlg.wait_for()
            dlg.locator(
                "canvas,.pv-docx-stack,.pv-table-scroll,.pv-pptx-stage svg,.pv-text,.pv-archive,.image-stage img,video,audio,[role=alert]"
            ).first.wait_for()
            p.wait_for_timeout(230)
            print(width, name, flush=True)
            if name.startswith(
                ("oversized", "empty", "invalid", "broken", "locked", "denied", "offline", "huge")
            ):
                assert dlg.locator("[role=alert]").count()
                if name == "offline.txt":
                    dlg.get_by_text("Retry").click()
                    dlg.locator(".pv-text").wait_for()
            else:
                assert not dlg.locator("[role=alert]").count()
            if os.getenv("PREVIEW_SHOTS"):
                p.screenshot(
                    path=Path(os.environ["PREVIEW_SHOTS"]) / f"pv-{width}-{name}.png"
                )
            if name == "oversized.xlsx":
                assert "too large" in dlg.locator("[role=alert]").inner_text()
            if name == "mixed.pdf":
                scroll = dlg.locator(".pv-pdf-scroll")

                def visible(number):
                    p.wait_for_function(
                        """n => {
                        const view = document.querySelector('.pv-pdf-scroll');
                        const box = view.getBoundingClientRect();
                        return document.querySelector('.pv-pdf-number').value == n &&
                          [...view.querySelectorAll('.pv-pdf-sheet')].some(sheet => {
                            const r = sheet.getBoundingClientRect();
                            return Math.abs(r.top - box.top) < 25 &&
                              r.left < box.left + box.width / 2 && r.right > box.left + box.width / 2;
                          });
                    }""",
                        arg=number,
                        timeout=3000,
                    )

                dlg.get_by_label("Zoom in").click()
                visible(1)
                scroll.press("PageDown")
                visible(2)
                scroll.evaluate("e => e.scrollLeft = 0")
                dlg.get_by_label("Next page").click()
                visible(3)
                dlg.get_by_label("Rotate left").click()
                visible(3)
            if name == "ringkasan.pdf":
                assert dlg.locator("canvas").first.bounding_box()["width"] > 100
                dlg.locator(".pv-pdf-scroll").press("PageDown")
                dlg.locator(".pv-pdf-scroll").press("Home")
                dlg.get_by_label("Next page").click()
                dlg.get_by_label("Page number").fill("3")
                dlg.get_by_label("Page number").press("Enter")
                dlg.get_by_label("Zoom in").click()
                dlg.get_by_label("Rotate left").click()
                dlg.get_by_text("Fit page").click()
                dlg.get_by_label("Find in PDF").fill("Medan")
                dlg.locator(".pv-pdf-hit").first.wait_for()
            if name == "laporan.docx":
                dlg.get_by_label("Zoom in").click()
                assert dlg.locator("table").count() and dlg.locator("img").count()
            if name == "presentasi.pptx":
                dlg.locator(".pv-pptx-stage").press("ArrowRight")
                dlg.get_by_text("Slide 2 of 3").wait_for()
                dlg.get_by_role("button", name="Slide 3", exact=True).click()
                dlg.get_by_text("Present", exact=True).click()
                p.wait_for_timeout(250)
                p.evaluate(
                    "()=>document.fullscreenElement && document.exitFullscreen()"
                )
            if name == "cabang.xlsx":
                dlg.get_by_text("Target", exact=True).click()
                dlg.get_by_text("Pertumbuhan").wait_for()
            if name == "pesanan.csv":
                grid = dlg.locator(".pv-table-scroll")
                grid.evaluate("e=>e.scrollTop=e.scrollHeight")
                dlg.get_by_role("rowheader", name="10000", exact=True).wait_for()
                assert dlg.locator("[role=row]").count() < 100
                dlg.locator("[role=columnheader] button").first.click()
                dlg.get_by_label("Find in sheet").fill("Medan")
                dlg.locator(".pv-table-hit").first.wait_for()
            if name == "pencarian.txt":
                search = dlg.get_by_label("Find text")
                hit = dlg.locator(".pv-hit")
                search.fill("Medan")
                expect(hit.locator("span")).to_have_text("500")
                expect(hit).to_be_in_viewport()
                for action in ("Next", "Prev", "Enter", "Shift+Enter"):
                    dlg.get_by_text("Earlier", exact=True).click()
                    expect(hit).to_have_count(0)
                    if action in ("Next", "Prev"):
                        dlg.get_by_role("button", name=action, exact=True).click()
                    else:
                        search.press(action)
                    expect(hit.locator("span")).to_have_text("500")
                    expect(hit).to_be_in_viewport()
                # The page and result index can both stay unchanged.
                dlg.locator(".pv-text").evaluate("el => el.scrollTop = 0")
                expect(hit).not_to_be_in_viewport()
                search.press("Enter")
                expect(hit).to_be_in_viewport()
            if name == "contoh.json":
                dlg.get_by_text("Pretty print").click()
                dlg.get_by_text("Wrap").click()
                dlg.get_by_label("Find text").fill("Bandung")
                dlg.locator(".pv-hit").wait_for()
            if name == "hostile.md":
                assert not dlg.locator("a,img,script").count()
            if name == "catatan.md":
                dlg.get_by_text("Raw", exact=True).click()
                dlg.locator(".pv-line").first.wait_for()
            if name == "contoh.zip":
                dlg.get_by_label("Search files").fill("laporan")
                dlg.get_by_text("View", exact=True).click()
                p.locator("dialog[open] dialog[open] .pv-docx-stack").wait_for()
                p.keyboard.press("Escape")
                p.locator("dialog[open] dialog[open]").wait_for(state="detached")
                with p.expect_download() as dl:
                    dlg.get_by_label("Download laporan.docx").click()
                assert dl.value.path().read_bytes() == files["laporan.docx"]
            if name in ["demo.webm", "nada.wav"]:
                dlg.locator("audio,video").evaluate("e=>e.play()")
            p.keyboard.press("Escape")
            p.locator("dialog[open]").wait_for(state="detached")
            if name == "baca.txt":
                p.get_by_label("View " + name, exact=True).click()
                with p.expect_download() as dl:
                    dlg.get_by_label("Download", exact=True).click()
                assert dl.value.path().read_bytes() == files[name]
                dlg.get_by_label("Close", exact=True).click()
                p.locator("dialog[open]").wait_for(state="detached")
    assert requests.count("sample.png") == 1
    assert not errors, errors
    b.close()
tmp.cleanup()
