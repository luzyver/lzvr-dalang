"""Run the mobile navigation flow against the screenshot fixtures, without a running server."""
from playwright.sync_api import sync_playwright

from capture import ORIGIN, new_page


def check(browser, width, height, theme):
    failures = set()
    context, page = new_page(browser, failures, theme, mobile=True)
    page.set_default_timeout(6000)
    page.set_viewport_size(dict(width=width, height=height))
    page.route("**/api/conversations/pagination/draft", lambda route: route.fulfill(json={"ok": True}))
    page.goto(ORIGIN + "/")

    def nav(name):
        page.locator(".mobile-nav").get_by_role("button", name=name).tap()

    def dismiss():
        head = page.locator(".sheet-head")
        page.wait_for_timeout(250)
        box = head.bounding_box()
        x = box["x"] + box["width"] / 2
        page.mouse.move(x, box["y"] + 10)
        page.mouse.down()
        page.mouse.move(x, box["y"] + 105, steps=5)
        page.mouse.up()
        page.locator(".mobile-sheet").wait_for(state="hidden")

    page.locator(".mobile-row").first.wait_for()
    page.get_by_role("button", name="Needs you").tap()
    assert page.get_by_text("Deploy the staging release", exact=True).is_visible()
    page.get_by_role("button", name="All chats").tap()
    page.get_by_label("Filter by project").select_option("shop")
    assert not page.get_by_text("Improve product search", exact=True).count()
    nav("New chat")
    page.locator(".sheet-close").tap()
    page.get_by_text("Add cursor pagination", exact=True).tap()
    editor = page.locator(".composer textarea")
    editor.fill("Unsent text")
    editor.blur()
    kind = page.locator(".change-tools .file-kind").first
    kind.wait_for()
    assert kind.evaluate("e => e.offsetHeight <= parseFloat(getComputedStyle(e).lineHeight) + 1"), "File type wrapped"
    nav("Chats")
    page.locator('.picker-title [aria-label="New chat"]').wait_for()
    project = page.locator('[data-project="shop"]')
    project.focus()
    page.keyboard.press("Alt+ArrowRight")
    assert page.locator("[data-project]").first.get_attribute("data-project") == "web"
    page.locator('[data-project="web"]').tap()
    assert page.get_by_text("Improve product search", exact=True).is_visible()
    dismiss()
    nav("Workspace")
    page.locator(".workspace-branch").tap()
    page.locator(".git-body").wait_for()
    page.keyboard.press("Escape")
    page.locator(".inspector").wait_for(state="hidden")
    nav("Approvals")
    page.locator(".request-row").first.tap()
    page.locator(".request-detail").first.wait_for()
    page.locator(".sheet-close").tap()
    assert editor.input_value() == "Unsent text"
    page.get_by_role("button", name="Back to inbox").tap()
    nav("Scheduled")
    page.locator(".schedules-page").wait_for()
    nav("More")
    page.get_by_text("Archived chats", exact=True).tap()
    page.locator(".archive-policy").wait_for()
    page.keyboard.press("Escape")
    nav("Chats")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.set_viewport_size(dict(width=1440, height=900))
    page.locator(".sidebar").wait_for()
    assert not page.locator(".mobile-nav").count()
    context.close()
    assert not failures, failures
    print(f"{width}x{height} {theme} passed", flush=True)


if __name__ == "__main__":
    with sync_playwright() as playwright:
        chromium = playwright.chromium.launch()
        for viewport in [(320, 640, "light"), (390, 844, "dark"), (768, 900, "dark")]:
            check(chromium, *viewport)
        chromium.close()
