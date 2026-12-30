// content.js — injected into the active tab via chrome.scripting.executeScript.
//
// Returns a single plain object describing the page:
//   { url, title, metaDescription, text, screenshot: null }
//
// `text` is the visible page text, lightly cleaned and capped at ~12k chars.
// The screenshot field is a wired-but-inactive stub (see §4 of the spec): the
// multimodal path is intentionally left disabled in v1, so this is always null.
//
// NOTE: This function is the body that chrome.scripting executes in the page.
// It must be self-contained — it cannot reference anything outside its own
// scope, because it is serialized and run in the target tab's world.

(() => {
  const MAX_TEXT_CHARS = 12000;

  // Below this, a <main>/<article> region is probably an empty shell or a
  // teaser, so we read the whole page instead.
  const MIN_REGION_CHARS = 200;

  // Elements whose text is boilerplate / chrome rather than content. <header>
  // is handled separately in isSiteHeader(): inside an article it holds the
  // title and key facts, not site chrome.
  const SKIP_SELECTOR = [
    "script",
    "style",
    "noscript",
    "template",
    "svg",
    "nav",
    "footer",
    "aside",
    "[hidden]"
  ].join(",");

  function getMetaDescription() {
    const candidates = [
      "meta[name='description']",
      "meta[property='og:description']",
      "meta[name='twitter:description']"
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel);
      const content = el && el.getAttribute("content");
      if (content && content.trim()) return content.trim();
    }
    return "";
  }

  // A page-level <header> is site chrome (logo, search, login) unless it carries
  // the page's <h1>. A <header> inside the content is always kept.
  function isSiteHeader(el) {
    return (
      el.localName === "header" &&
      !el.closest("main, article, section") &&
      !el.querySelector("h1")
    );
  }

  // aria-hidden usually marks decoration or duplicate text. But sites also set it
  // on everything behind an open dialog (cookie banner, sign-up prompt), and that
  // is the page the reader wants summarized.
  function isDecoration(el) {
    const mainContent = "main, [role='main'], h1";
    return (
      el.matches("[aria-hidden='true']") &&
      !el.matches(mainContent) &&
      !el.querySelector(mainContent)
    );
  }

  function isBoilerplate(el) {
    return el.matches(SKIP_SELECTOR) || isSiteHeader(el) || isDecoration(el);
  }

  // Whether the page shows a gap between the text in `el` and the text after it.
  // Prices and headlines are often split into touching boxes ("$24" + ".99") that
  // read as one word, so a separate box alone doesn't mean a separate word.
  function hasGapAfter(el) {
    const range = document.createRange();
    const rectsOf = (node) => {
      range.selectNodeContents(node);
      return [...range.getClientRects()].filter((rect) => rect.width > 0);
    };

    const last = rectsOf(el).pop();
    if (!last) return false;

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    walker.currentNode = el;
    while (walker.nextNode()) {
      if (el.contains(walker.currentNode)) continue;
      const [next] = rectsOf(walker.currentNode);
      if (!next) continue; // not rendered
      const onOtherLine = next.top >= last.bottom || next.bottom <= last.top;
      const gap = Math.max(next.left - last.right, last.left - next.right);
      // A normal space is about a quarter of the font size.
      return onOtherLine || gap > parseFloat(getComputedStyle(el).fontSize) * 0.2;
    }
    return false;
  }

  // Append the visible text under `node` to `out`, with a newline around each
  // block and a tab after each table cell.
  //
  // This reads the LIVE page and never modifies it. innerText isn't usable here:
  // on a cloned (unrendered) node it ignores CSS, so hidden text leaks in and
  // line breaks vanish; on the live node it can't leave out the boilerplate.
  function collectText(node, out) {
    if (node.nodeType === Node.TEXT_NODE) {
      const style = getComputedStyle(node.parentElement);
      if (style.visibility !== "visible") return;
      const keepsLineBreaks = style.whiteSpace.startsWith("pre");
      out.push(keepsLineBreaks ? node.data : node.data.replace(/\s+/g, " "));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.localName === "br") {
      out.push("\n");
      return;
    }

    // display:contents elements have no box of their own, so checkVisibility()
    // reports false for them even though their children are shown.
    const { display } = getComputedStyle(node);
    if (display !== "contents" && !node.checkVisibility()) return;

    // Closed dropdowns don't render their options, but the choices (sizes, dates)
    // are often key info.
    if (node.localName === "select") {
      out.push(` ${[...node.options].map((o) => o.label).join(", ")} `);
      return;
    }

    // A collapsed <details> only shows its summary.
    const collapsed = node.localName === "details" && !node.open;
    const children = collapsed
      ? node.querySelectorAll(":scope > summary")
      : node.childNodes;

    const isCell = display === "table-cell";
    const isInline = display.startsWith("inline") || display === "contents";
    const isBlock = !isCell && !isInline;

    if (isBlock) out.push("\n");
    // Checked here rather than on `node`, so the region we chose to read is never
    // skipped itself.
    children.forEach((child) => {
      const skip = child.nodeType === Node.ELEMENT_NODE && isBoilerplate(child);
      if (!skip) collectText(child, out);
    });
    if (isBlock) out.push("\n");
    else if (isCell) out.push("\t");
    else if (display.startsWith("inline-") && hasGapAfter(node)) out.push(" ");
  }

  function readText(root) {
    const out = [];
    collectText(root, out);
    // Collapse runs of blank lines and trailing whitespace into something
    // compact and readable for the model.
    return out
      .join("")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter((line) => line.length > 0)
      .join("\n");
  }

  // Visible elements matching `selector` (outermost only, so comments nested in
  // an article don't count as articles), as text, longest first.
  function readRegions(selector) {
    return [...document.querySelectorAll(selector)]
      .filter((el) => !el.parentElement.closest(selector) && el.checkVisibility())
      .map(readText)
      .sort((a, b) => b.length - a.length);
  }

  // Prefer <main>. Without one, use a dominant <article>. Otherwise read the
  // whole page.
  function pickContent() {
    const [main = ""] = readRegions("main, [role='main']");
    if (main.length >= MIN_REGION_CHARS) return main;
    // A short <main> may be the real content (a booking confirmation), so read the
    // whole page, which includes it, rather than an <article> that doesn't.
    if (main) return readText(document.body);

    // One article outweighing all the others is the page's subject. Several of
    // similar size are a feed or listing, where the whole page is the content.
    const [article = "", ...others] = readRegions("article");
    const othersLength = others.reduce((sum, text) => sum + text.length, 0);
    if (article.length >= MIN_REGION_CHARS && article.length >= othersLength) {
      return article;
    }

    return document.body ? readText(document.body) : "";
  }

  function extractText() {
    return pickContent().slice(0, MAX_TEXT_CHARS);
  }

  return {
    url: document.location.href,
    title: (document.title || "").trim(),
    metaDescription: getMetaDescription(),
    text: extractText(),
    // Screenshot stub: multimodal input is wired but inactive in v1.
    screenshot: null
  };
})();
