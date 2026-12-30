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
    "[aria-hidden='true']",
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
    if (node.matches(SKIP_SELECTOR) || isSiteHeader(node)) return;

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
    children.forEach((child) => collectText(child, out));
    if (isBlock) out.push("\n");
    else if (isCell) out.push("\t");
    else if (display.startsWith("inline-")) out.push(" ");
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

  // Prefer <main>, then a dominant <article>, then the whole page.
  function pickContent() {
    const [main = ""] = readRegions("main, [role='main']");
    if (main.length >= MIN_REGION_CHARS) return main;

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
