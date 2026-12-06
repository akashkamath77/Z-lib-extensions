const http = require("node:http");
const { createHash, timingSafeEqual } = require("node:crypto");
const { Readable } = require("node:stream");

const DEFAULT_BASE = "https://z-lib.gd";
const MAX_RESULTS = 40;
const challengeCookies = new Map();

function xml(value = "") {
  return String(value).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"
  })[c]);
}
function decode(value = "") {
  return String(value).replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}
function cleanText(value = "") {
  return decode(String(value).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
}
function sanitizeDescription(value = "") {
  let html = String(value).replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|form)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const allowed = new Set(["p","br","strong","b","em","i","u","ul","ol","li","blockquote","sub","sup","a"]);
  return html.replace(/<\/?([a-z0-9]+)\b([^>]*)>/gi, (tag, rawName, attrs) => {
    const name = rawName.toLowerCase();
    if (!allowed.has(name)) return "";
    if (/^<\s*\//.test(tag)) return "</" + name + ">";
    if (name === "br") return "<br/>";
    if (name !== "a") return "<" + name + ">";
    const href = attr(attrs, "href");
    try {
      const url = new URL(decode(href));
      if (!href || !["https:", "http:"].includes(url.protocol)) return "<a>";
      return '<a href="' + url.href + '" rel="noopener noreferrer">';
    } catch { return "<a>"; }
  }).trim();
}
function attr(source = "", name) {
  const match = source.match(new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(['\"])(.*?)\\1", "i"));
  return match ? decode(match[2]) : "";
}
function extractBookDescription(html) {
  const match = /<div\b(?=[^>]*\bid=['"]bookDescriptionBox['"])[^>]*>/i.exec(html);
  if (!match) return "";
  const start = match.index + match[0].length;
  const tags = /<\/?div\b[^>]*>/gi;
  tags.lastIndex = start;
  let depth = 1;
  let token;
  while ((token = tags.exec(html))) {
    if (/^<\s*\//.test(token[0])) depth--;
    else if (!/\/\s*>$/.test(token[0])) depth++;
    if (depth === 0) return html.slice(start, token.index);
  }
  return "";
}

function allowedBookPath(path) {
  return /^\/book\/[^/]+\/.+\.html$/i.test(path);
}
function formatMime(format) {
  return ({
    epub: "application/epub+zip", pdf: "application/pdf",
    mobi: "application/x-mobipocket-ebook", azw3: "application/vnd.amazon.ebook",
    fb2: "application/x-fictionbook+xml", djvu: "image/vnd.djvu",
    txt: "text/plain", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    rtf: "application/rtf", html: "text/html",
    cbz: "application/vnd.comicbook+zip", cbr: "application/vnd.comicbook-rar"
  })[format] || "application/octet-stream";
}
function isBrowserCheck(body) {
  return /<title[^>]*>\s*(?:Checking your browser|Just a moment|Access denied|Attention required)/i.test(body);
}
function solveBrowserCheck(body) {
  const seedMatch = body.match(/\['([0-9a-f]{32,128})','c_token=','array'\]/i);
  const target = body.match(/s\s*\[\s*n1\s*\]\s*===\s*0x([0-9a-f]+).*?s\s*\[\s*n1\s*\+\s*0x1\s*\]\s*===\s*0x([0-9a-f]+)/i);
  if (!seedMatch || !target || !body.includes("c_time=")) {
    throw new Error("Unsupported Z-Library browser-check format.");
  }
  const seed = seedMatch[1];
  const offset = parseInt(seed[0], 16);
  const first = parseInt(target[1], 16);
  const second = parseInt(target[2], 16);
  if (offset >= 19 || first > 255 || second > 255) throw new Error("Invalid browser-check parameters.");
  const started = Date.now();
  for (let nonce = 0; nonce < 1000000; nonce++) {
    const digest = createHash("sha1").update(seed + nonce, "ascii").digest();
    if (digest[offset] === first && digest[offset + 1] === second) {
      return "c_token=" + seed + nonce + "; c_time=" + ((Date.now() - started) / 1000);
    }
    if (nonce > 0 && nonce % 4096 === 0 && Date.now() - started > 15000) break;
  }
  throw new Error("Browser-check computation exceeded 15 seconds or one million attempts.");
}

async function upstream(input, env, init = {}) {
  let current = new URL(input);
  let method = init.method || "GET";
  let body = init.body;
  let challengeRetried = false;
  for (let hop = 0; hop < 7; hop++) {
    const headers = new Headers(init.headers || {});
    headers.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128 Safari/537.36");
    headers.set("Accept", "text/html,application/xhtml+xml,application/epub+zip,*/*");
    const configuredBase = new URL(env.ZLIB_BASE || DEFAULT_BASE);
    const bookOrigin = current.origin === configuredBase.origin;
    const readerOrigin = /^https:\/\/reader\.z-lib\.(?:do|gd)$/i.test(current.origin);
    const challengeCookie = challengeCookies.get(current.origin);
    const cookies = [];
    if (bookOrigin && env.ZLIB_COOKIE) cookies.push(env.ZLIB_COOKIE);
    if ((bookOrigin || readerOrigin) && challengeCookie) cookies.push(challengeCookie);
    if (cookies.length) headers.set("Cookie", cookies.join("; "));
    else headers.delete("Cookie");

    const response = await fetch(current, { method, headers, body, redirect: "manual" });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) return response;
      const next = new URL(location, current);
      if (next.protocol !== "https:") throw new Error("Upstream attempted an insecure redirect.");
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method !== "GET" && method !== "HEAD")) {
        method = "GET";
        body = undefined;
      }
      current = next;
      continue;
    }

    const type = response.headers.get("content-type") || "";
    if (!challengeRetried && (response.status === 503 || /text\/html/i.test(type))) {
      const html = await response.clone().text();
      if (isBrowserCheck(html)) {
        if (!bookOrigin && !readerOrigin) throw new Error("Browser challenge came from an unexpected host.");
        challengeCookies.set(current.origin, solveBrowserCheck(html));
        challengeRetried = true;
        continue;
      }
    }
    if (challengeRetried && (response.status === 503 || (response.headers.get("content-type") || "").includes("text/html")) && isBrowserCheck(await response.clone().text())) {
      challengeCookies.delete(current.origin);
      throw new Error("Z-Library did not accept the browser-check response.");
    }
    return response;
  }
  throw new Error("Too many upstream redirects.");
}

function parseCards(html, base) {
  const books = [];
  const seen = new Set();
  const highResolutionCover = value => {
    if (!value || /^(?:data:|blob:)/i.test(value)) return "";
    try {
      const image = new URL(value, base);
      if (image.protocol !== "https:") return "";
      // The HAR confirms the same cover identifier is served from covers300.
      image.pathname = image.pathname.replace(/\/covers100\//i, "/covers300/");
      return image.href;
    } catch { return ""; }
  };
  const add = (href, cardAttrs, body) => {
    if (!href) return;
    try {
      const url = new URL(href, base);
      if (url.origin !== new URL(base).origin || !allowedBookPath(url.pathname) || seen.has(url.pathname)) return;
      const titleNode = body.match(/<[^>]*slot=['"]title['"][^>]*>([\s\S]*?)<\/[\w:-]+>/i);
      const authorNode = body.match(/<[^>]*slot=['"]author['"][^>]*>([\s\S]*?)<\/[\w:-]+>/i);
      const title = cleanText(attr(cardAttrs, "data-title") || attr(cardAttrs, "title") || (titleNode && titleNode[1]) || "");
      if (!title) return;
      seen.add(url.pathname);

      const imageNode = body.match(/<z-cover\b[^>]*>[\s\S]*?<img\b([^>]*)>/i) || body.match(/<img\b([^>]*)>/i);
      const rawCover = attr(cardAttrs, "data-cover") || attr(cardAttrs, "cover") ||
        (imageNode ? (attr(imageNode[1], "src") || attr(imageNode[1], "data-src")) : "");
      // Current Z-Library search cards use plain attributes (publisher, year,
      // language, extension, filesize, rating, quality, isbn, id), not data-*.
      const book = {
        title,
        path: url.pathname,
        cover: highResolutionCover(rawCover),
        author: cleanText(attr(cardAttrs, "data-author") || attr(cardAttrs, "author") || (authorNode && authorNode[1]) || ""),
        publisher: cleanText(attr(cardAttrs, "data-publisher") || attr(cardAttrs, "publisher")),
        year: cleanText(attr(cardAttrs, "data-year") || attr(cardAttrs, "year")),
        language: cleanText(attr(cardAttrs, "data-language") || attr(cardAttrs, "language")),
        format: cleanText(attr(cardAttrs, "data-extension") || attr(cardAttrs, "extension")).toLowerCase(),
        fileSize: cleanText(attr(cardAttrs, "data-filesize") || attr(cardAttrs, "filesize")),
        rating: cleanText(attr(cardAttrs, "data-rating") || attr(cardAttrs, "rating")),
        quality: cleanText(attr(cardAttrs, "data-quality") || attr(cardAttrs, "quality")),
        isbn: cleanText(attr(cardAttrs, "data-isbn") || attr(cardAttrs, "isbn")),
        bookId: cleanText(attr(cardAttrs, "data-id") || attr(cardAttrs, "id"))
      };
      books.push(book);
    } catch {}
  };

  const cards = /<z-bookcard\b([^>]*)>([\s\S]*?)<\/z-bookcard>/gi;
  let match;
  while ((match = cards.exec(html)) && books.length < MAX_RESULTS) {
    add(attr(match[1], "href"), match[1], match[2]);
  }

  if (!books.length) {
    const links = /<a\b([^>]*href=['"]([^'"]*\/book\/[^'"]+)['"][^>]*)>([\s\S]*?)<\/a>/gi;
    while ((match = links.exec(html)) && books.length < MAX_RESULTS) {
      const img = match[3].match(/<img\b[^>]*(?:data-src|src)=['"]([^'"]+)['"][^>]*>/i);
      const cover = match[3].match(/<z-cover\b[^>]*title=['"]([^'"]+)['"]/i);
      const fallbackAttrs = 'data-title="' + xml(attr(match[1], "title") || cleanText(match[3])) + '"' +
        (img ? ' data-cover="' + xml(img[1]) + '"' : "");
      add(match[2], fallbackAttrs, match[3]);
    }
  }
  if (!books.length && /nothing (?:has been|was) found|no (?:books|results) found|no results matching/i.test(cleanText(html))) return [];
  if (!books.length) throw new Error("Search page contained no recognizable book cards. Z-Library may have changed its page layout.");
  return books;
}
function parseDetails(html, path, base) {
  const title = cleanText(html.match(/<h1[^>]*class=['"][^'"]*book-title[^'"]*['"][^>]*>([\s\S]*?)<\/h1>/i)?.[1] || "");
  const author = cleanText(html.match(/<i[^>]*class=['"][^'"]*\bauthors\b[^'"]*['"][^>]*>([\s\S]*?)<\/i>/i)?.[1] || "");

  // Z-Library exposes the complete book record as Schema.org JSON-LD.
  let schema = {};
  for (const match of html.matchAll(/<script\b[^>]*type=['"]application\/ld\+json['"][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const candidate = JSON.parse(match[1].trim());
      const records = Array.isArray(candidate) ? candidate : [candidate];
      schema = records.find(item => item && item["@type"] === "Book") || schema;
      if (schema["@type"] === "Book") break;
    } catch {}
  }

  const properties = {};
  const propertyStarts = [...html.matchAll(/<div\b[^>]*class=['"][^'"]*\bbookProperty\b[^'"]*['"][^>]*>/gi)];
  for (let i = 0; i < propertyStarts.length; i++) {
    const start = propertyStarts[i].index;
    const end = i + 1 < propertyStarts.length ? propertyStarts[i + 1].index : Math.min(html.length, start + 3000);
    const block = html.slice(start, end);
    const label = cleanText(block.match(/<div\b[^>]*class=['"][^'"]*\bproperty_label\b[^'"]*['"][^>]*>([\s\S]*?)<\/div>/i)?.[1] || "");
    const value = cleanText(block.match(/<(?:div|span)\b[^>]*class=['"][^'"]*\bproperty_value\b[^'"]*['"][^>]*>([\s\S]*?)<\/(?:div|span)>/i)?.[1] || "");
    if (label && value) {
      const key = label.replace(/:\s*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "_");
      properties[key] = value;
    }
  }

  const coverBlock = html.match(/<z-cover\b([^>]*)>([\s\S]*?)<\/z-cover>/i);
  const coverImage = coverBlock && coverBlock[2].match(/<img\b([^>]*)>/i);
  const coverSource = (coverImage && (attr(coverImage[1], "src") || attr(coverImage[1], "data-src"))) ||
    (typeof schema.image === "string" ? schema.image : "");
  let cover = "";
  try {
    if (coverSource) {
      const candidate = new URL(decode(coverSource), base);
      if (candidate.protocol === "https:") cover = candidate.href;
    }
  } catch {}

  const descriptionHtml =
    extractBookDescription(html) ||
    (typeof schema.description === "string" ? schema.description : "") ||
    (typeof schema.review?.reviewBody === "string" ? schema.review.reviewBody : "");
  const description = sanitizeDescription(descriptionHtml);
  const descriptionText = cleanText(descriptionHtml)
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();

  const tagBlock = html.match(/<z-tags\b[^>]*>([\s\S]*?)<\/z-tags>/i);
  const tags = tagBlock
    ? [...tagBlock[1].matchAll(/<tag\b[^>]*>([\s\S]*?)<\/tag>/gi)].map(m => cleanText(m[1])).filter(Boolean)
    : [];

  const schemaKeywords = Array.isArray(schema.keywords)
    ? schema.keywords
    : String(schema.keywords || schema.genre || "").split(/[,;|]/);
  for (const tag of schemaKeywords.map(cleanText).filter(Boolean)) {
    if (!tags.includes(tag)) tags.push(tag);
  }

  const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)];
  const downloadAnchor = anchors.find(m => /\baddDownloadedBook\b/i.test(attr(m[1], "class")));
  let download = "";
  let bookId = "";
  if (downloadAnchor) {
    try {
      const candidate = new URL(attr(downloadAnchor[1], "href"), base);
      if (candidate.origin === new URL(base).origin && /^\/dl\/[A-Za-z0-9_-]+$/.test(candidate.pathname)) download = candidate.pathname;
      const candidateId = attr(downloadAnchor[1], "data-book_id") || attr(downloadAnchor[1], "data-book-id");
      if (/^\d+$/.test(candidateId)) bookId = candidateId;
    } catch {}
  }

  const conversions = [...html.matchAll(/<a\b([^>]*class=['"][^'"]*\bconverterLink\b[^'"]*['"][^>]*)>/gi)]
    .map(match => attr(match[1], "data-convert_to").toLowerCase())
    .filter((format, index, all) => ["epub", "fb2", "pdf", "mobi", "txt", "rtf"].includes(format) && all.indexOf(format) === index);

  const fileInfo = properties.file || "";
  const format = (fileInfo.match(/\b(EPUB|PDF|MOBI|AZW3|FB2|DJVU|TXT|DOCX|RTF|HTML|CBZ|CBR)\b/i) || [])[1]?.toLowerCase() || "";
  const fileSize = (fileInfo.match(/\b\d+(?:\.\d+)?\s*(?:KB|MB|GB)\b/i) || [])[0] || "";
  if (!bookId) {
    const idMatch = html.match(/\bdata-book_id=['"](\d+)['"]/i) ||
      html.match(/\bdata-book-id=['"](\d+)['"]/i);
    if (idMatch) bookId = idMatch[1];
  }

  const isbn10 = properties.isbn_10 || "";
  const isbn13 = properties.isbn_13 || schema.isbn || "";
  const categories = properties.categories || "";
  const language = properties.language || schema.inLanguage?.name || schema.inLanguage || "";
  const publisher = properties.publisher || schema.publisher?.name || "";
  const year = properties.year || schema.datePublished || "";
  const pages = properties.pages || schema.numberOfPages || "";
  const edition = properties.edition || "";

  return {
    title: title || schema.name || "",
    author: author || (Array.isArray(schema.author) ? schema.author.map(a => a.name).filter(Boolean).join(", ") : schema.author?.name || ""),
    language: String(language),
    cover, download, bookId, conversions, format, fileSize, path, properties,
    publisher: String(publisher),
    year: String(year),
    edition: String(edition),
    pages: String(pages),
    categories,
    isbn: String(isbn13 || isbn10 || ""),
    isbn10, isbn13: String(isbn13),
    tags,
    description,
    descriptionText,
    hash: (path.split("/")[2] || "")
  };
}



async function enrichBook(book, base) {
  try {
    const response = await upstream(base + book.path, process.env);
    if (!response.ok) return book;
    const detail = parseDetails(await response.text(), book.path, base);
    const enriched = { ...book, ...detail, title: detail.title || book.title, cover: detail.cover || book.cover };
    enriched.otherFormats = [];
    if (enriched.hash) {
      try {
        const formatsResponse = await upstream(base + "/papi/book/" + encodeURIComponent(enriched.hash) + "/formats", process.env, {
          headers: { "Accept": "application/json", "Referer": base + book.path }
        });
        if (formatsResponse.ok) {
          const formatsData = await formatsResponse.json();
          if (Array.isArray(formatsData.books)) enriched.otherFormats = formatsData.books;
        }
      } catch {}
    }
    return enriched;
  } catch {
    return book;
  }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function feed(title, self, entries, extra = "") {
  return '<?xml version="1.0" encoding="UTF-8"?>' +
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:opds="http://opds-spec.org/2010/catalog" xmlns:dc="http://purl.org/dc/terms/">' +
    "<id>" + xml(self) + "</id><title>" + xml(title) + "</title><updated>" + new Date().toISOString() + "</updated>" +
    '<link rel="self" href="' + xml(self) + '" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>' +
    extra + entries.join("") + "</feed>";
}
function bookEntry(book, origin, key) {
  const links = [];
  const addAcquisition = (href, format, title) => {
    if (!href) return;
    links.push('<link rel="http://opds-spec.org/acquisition/open-access" href="' + xml(href) +
      '" type="' + formatMime(format) + '" title="' + xml(title || String(format).toUpperCase()) + '"/>');
  };

  if (book.download) {
    addAcquisition(
      origin + "/opds/download?path=" + encodeURIComponent(book.download) + "&book=" + encodeURIComponent(book.path) + "&key=" + encodeURIComponent(key),
      book.format || "bin",
      book.format ? book.format.toUpperCase() : "Download"
    );
  }

  for (const item of (book.otherFormats || [])) {
    const extension = String(item.extension || "").toLowerCase();
    let source;
    try { source = new URL(item.dl || "", process.env.ZLIB_BASE || DEFAULT_BASE); } catch { continue; }
    const baseOrigin = new URL(process.env.ZLIB_BASE || DEFAULT_BASE).origin;
    if (!/^[a-z0-9]{2,8}$/.test(extension) || source.origin !== baseOrigin || !/^\/dl\/[A-Za-z0-9_-]+$/.test(source.pathname)) continue;
    addAcquisition(
      origin + "/opds/download?path=" + encodeURIComponent(source.pathname + source.search) + "&book=" + encodeURIComponent(book.path) + "&key=" + encodeURIComponent(key),
      extension,
      extension.toUpperCase()
    );
  }

  for (const format of (book.conversions || [])) {
    if (!book.download || !book.bookId) continue;
    addAcquisition(
      origin + "/opds/convert?bookId=" + encodeURIComponent(book.bookId) +
        "&path=" + encodeURIComponent(book.download) + "&book=" + encodeURIComponent(book.path) +
        "&format=" + encodeURIComponent(format) + "&key=" + encodeURIComponent(key),
      format,
      format.toUpperCase()
    );
  }

  const subjects = [...new Set([
    ...(book.categories ? String(book.categories).split(/[,;|]/).map(s => s.trim()) : []),
    ...(book.tags || [])
  ].filter(Boolean))];
  const subjectTags = subjects.map(tag =>
    '<category term="' + xml(tag) + '"/><dc:subject>' + xml(tag) + '</dc:subject>'
  ).join("");
  const summary = (book.descriptionText || "").slice(0, 500);
  const content = book.description ? '<content type="html">' + xml(book.description) + '</content>' : "";
  const cover = book.cover
    ? '<link rel="http://opds-spec.org/image" href="' + xml(book.cover) + '" type="image/jpeg"/>' +
      '<link rel="http://opds-spec.org/image/thumbnail" href="' + xml(book.cover) + '" type="image/jpeg"/>'
    : "";
  const detailUrl = origin + "/opds/book?path=" + encodeURIComponent(book.path) + "&key=" + encodeURIComponent(key);
  // Keep the details feed as navigation only. Marking it as an acquisition
  // makes Readest render a second, misleading "Download" action beside formats.
  const detailLink =
    '<link rel="alternate" href="' + xml(detailUrl) +
    '" type="application/atom+xml;profile=opds-catalog;kind=acquisition"/>';

  return "<entry><title>" + xml(book.title) + "</title><id>" + xml(book.path) + "</id><updated>" + new Date().toISOString() + "</updated>" +
    (book.author ? "<author><name>" + xml(book.author) + "</name></author>" : "") +
    (book.publisher ? "<dc:publisher>" + xml(book.publisher) + "</dc:publisher>" : "") +
    (book.year ? "<dc:issued>" + xml(book.year) + "</dc:issued>" : "") +
    (book.language ? "<dc:language>" + xml(book.language) + "</dc:language>" : "") +
    (book.isbn ? "<dc:identifier>" + xml(book.isbn) + "</dc:identifier>" : "") +
    subjectTags + cover + links.join("") + detailLink +
    (summary ? '<summary type="text">' + xml(summary) + '</summary>' : "") +
    content + "</entry>";
}

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}
function requestOrigin(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  return proto + "://" + host;
}
function authorized(provided, expected) {
  if (!expected || !provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "GET only");
    const origin = requestOrigin(req);
    const u = new URL(req.url, origin);
    if (u.pathname === "/health") return send(res, 200, "readest-zlib-opds-v3");
    const key = u.searchParams.get("key") || "";
    if (!authorized(key, process.env.OPDS_KEY)) return send(res, 401, "Unauthorized. Check the OPDS key.");
    const base = (process.env.ZLIB_BASE || DEFAULT_BASE).replace(/\/$/, "");
    const xmlHeaders = { "Content-Type": "application/atom+xml; charset=utf-8", "Cache-Control": "no-store" };

    if (u.pathname === "/" || u.pathname === "/opds") {
      const extra = '<link rel="search" href="' + xml(origin + "/opds/search.xml?key=" + encodeURIComponent(key)) +
        '" type="application/opensearchdescription+xml" title="Search Z-Library"/>' +
        '<link rel="subsection" href="' + xml(origin + "/opds/popular?key=" + encodeURIComponent(key)) +
        '" type="application/atom+xml;profile=opds-catalog;kind=acquisition" title="Popular books"/>';
      res.writeHead(200, xmlHeaders);
      return res.end(feed("Z-Library", origin + "/opds?key=" + encodeURIComponent(key), [], extra));
    }

    if (u.pathname === "/opds/search.xml") {
      const body = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/"><ShortName>Z-Library</ShortName>' +
        '<Description>Search Z-Library</Description><Url type="application/atom+xml;profile=opds-catalog;kind=acquisition" template="' +
        xml(origin) + '/opds/search?q={searchTerms}&amp;key=' + encodeURIComponent(key) + '"/></OpenSearchDescription>';
      return send(res, 200, body, "application/opensearchdescription+xml; charset=utf-8");
    }

    if (u.pathname === "/opds/search" || u.pathname === "/opds/popular") {
      const q = (u.searchParams.get("q") || "").trim();
      if (u.pathname.endsWith("/search") && (!q || q.length > 160)) return send(res, 400, "Search term must be 1–160 characters.");
      const target = u.pathname.endsWith("/popular")
        ? base + "/popular?languages%5B%5D=english"
        : base + "/s/" + encodeURIComponent(q) + "?languages%5B%5D=english";
      const response = await upstream(target, process.env);
      const html = await response.text();
      if (!response.ok) return send(res, 502, "Z-Library returned HTTP " + response.status + ".");
      const books = parseCards(html, base);
      // Readest displays OPDS entry metadata directly in the results list.
      // Enrich each result so descriptions, subjects and every download format
      // are present in the same entry, rather than hidden behind another feed.
      const enrichedBooks = await mapLimit(books, 4, book => enrichBook(book, base));
      const entries = enrichedBooks.map(book => bookEntry(book, origin, key));
      const self = origin + u.pathname + (q ? "?q=" + encodeURIComponent(q) + "&key=" + encodeURIComponent(key) : "?key=" + encodeURIComponent(key));
      res.writeHead(200, xmlHeaders);
      return res.end(feed(q ? "Search: " + q : "Popular books", self, entries));
    }

    if (u.pathname === "/opds/book") {
      const path = u.searchParams.get("path") || "";
      if (!allowedBookPath(path)) return send(res, 400, "Invalid book path.");
      const response = await upstream(base + path, process.env);
      const html = await response.text();
      if (!response.ok) return send(res, 502, "Z-Library returned HTTP " + response.status + ".");
      const book = parseDetails(html, path, base);
      if (!book.title) return send(res, 502, "Could not parse the book details page.");
      if (book.language && !/^english$/i.test(book.language)) return send(res, 404, "This catalogue currently lists English-language books only.");

      // Z-Library's "Other formats" list is loaded from this endpoint using
      // the public book hash (not the numeric book ID).
      book.otherFormats = [];
      if (book.hash) {
        try {
          const formatsResponse = await upstream(base + "/papi/book/" + encodeURIComponent(book.hash) + "/formats", process.env, {
            headers: { "Accept": "application/json", "Referer": base + path }
          });
          if (formatsResponse.ok) {
            const formatsData = await formatsResponse.json();
            if (Array.isArray(formatsData.books)) book.otherFormats = formatsData.books;
          }
        } catch {}
      }

      const acquisition = book.download
        ? '<link rel="http://opds-spec.org/acquisition/open-access" href="' + xml(origin + "/opds/download?path=" + encodeURIComponent(book.download) + "&book=" + encodeURIComponent(book.path) + "&key=" + encodeURIComponent(key)) +
          '" type="' + formatMime(book.format) + '" title="' + xml(book.format ? book.format.toUpperCase() : "Download") + '"/>'
        : "";

      const otherFormatLinks = book.otherFormats.map(item => {
        const extension = String(item.extension || "").toLowerCase();
        let source;
        try { source = new URL(item.dl || "", base); } catch { return ""; }
        if (!/^[a-z0-9]{2,8}$/.test(extension) || source.origin !== base || !/^\/dl\/[A-Za-z0-9_-]+$/.test(source.pathname)) return "";
        const target = origin + "/opds/download?path=" + encodeURIComponent(source.pathname + source.search) + "&book=" + encodeURIComponent(book.path) + "&key=" + encodeURIComponent(key);
        return '<link rel="http://opds-spec.org/acquisition/open-access" href="' + xml(target) +
          '" type="' + formatMime(extension) + '" title="' + xml(extension.toUpperCase()) + '"/>';
      }).join("");

      const conversionLinks = book.download && book.bookId
        ? book.conversions.map(format =>
            '<link rel="http://opds-spec.org/acquisition/open-access" href="' + xml(origin + "/opds/convert?bookId=" + encodeURIComponent(book.bookId) +
              "&path=" + encodeURIComponent(book.download) + "&book=" + encodeURIComponent(book.path) + "&format=" + encodeURIComponent(format) + "&key=" + encodeURIComponent(key)) +
            '" type="' + formatMime(format) + '" title="' + xml(format.toUpperCase()) + '"/>'
          ).join("")
        : "";

      const imageLinks = book.cover
        ? '<link rel="http://opds-spec.org/image" href="' + xml(book.cover) + '" type="image/jpeg"/>' +
          '<link rel="http://opds-spec.org/image/thumbnail" href="' + xml(book.cover) + '" type="image/jpeg"/>'
        : "";
      const subjects = [...new Set([...(book.categories ? String(book.categories).split(/[,;|]/).map(s => s.trim()) : []), ...(book.tags || [])].filter(Boolean))];
      const subjectTags = subjects.map(tag =>
        '<category term="' + xml(tag) + '"/><dc:subject>' + xml(tag) + '</dc:subject>'
      ).join("");
      const summary = (book.descriptionText || "").slice(0, 500);
      const body = '<?xml version="1.0" encoding="UTF-8"?>' +
        '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/terms/"><id>' + xml(base + path) + '</id><title>' + xml(book.title) +
        '</title><updated>' + new Date().toISOString() + '</updated><entry><title>' + xml(book.title) + '</title><id>' + xml(base + path) +
        '</id><updated>' + new Date().toISOString() + '</updated>' +
        (book.author ? '<author><name>' + xml(book.author) + '</name></author>' : "") +
        (book.publisher ? '<dc:publisher>' + xml(book.publisher) + '</dc:publisher>' : "") +
        (book.year ? '<dc:issued>' + xml(book.year) + '</dc:issued>' : "") +
        (book.language ? '<dc:language>' + xml(book.language) + '</dc:language>' : "") +
        (book.isbn ? '<dc:identifier>' + xml(book.isbn) + '</dc:identifier>' : "") +
        subjectTags + imageLinks + acquisition + otherFormatLinks + conversionLinks +
        (summary ? '<summary type="text">' + xml(summary) + '</summary>' : "") +
        (book.description ? '<content type="html">' + xml(book.description) + '</content>' : "") +
        '</entry></feed>';
      res.writeHead(200, xmlHeaders);
      return res.end(body);
    }

    if (u.pathname === "/opds/convert") {
      const bookId = u.searchParams.get("bookId") || "";
      const path = u.searchParams.get("path") || "";
      const bookPath = u.searchParams.get("book") || "";
      const format = (u.searchParams.get("format") || "").toLowerCase();
      if (!/^\d+$/.test(bookId) || !/^\/dl\/[A-Za-z0-9_-]+$/.test(path) || !allowedBookPath(bookPath) ||
          !["epub", "fb2", "pdf", "mobi", "txt", "rtf"].includes(format)) {
        return send(res, 400, "Invalid conversion request.");
      }

      const referer = base + bookPath;
      const conversion = await upstream(base + "/papi/book/" + bookId + "/file-conversion/" + format, process.env, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "Origin": base,
          "Referer": referer
        },
        body: JSON.stringify({ method: "POST" })
      });
      const conversionText = await conversion.text();
      let result = {};
      try { result = JSON.parse(conversionText); } catch {}
      const jobId = result.jobId ?? result.job_id ?? result.id ?? result.job?.jobId ?? result.job?.id;
      if (!conversion.ok || result.success !== 1 || !jobId) {
        const detail = cleanText(result.error || result.message || conversionText);
        return send(res, 502, "Z-Library could not start " + format.toUpperCase() + " conversion (HTTP " +
          conversion.status + "). " + (detail || "No job ID was returned."));
      }

      // Poll only this conversion job. Z-Library has returned the converted
      // /dl/ URL in the HTML message, rather than a JSON downloadUrl field.
      let completedJob = null;
      let lastJobStatus = "pending";
      for (let attempt = 0; attempt < 30; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 2000));
        const statusResponse = await upstream(base + "/papi/book/" + bookId + "/file-conversion/jobs", process.env, {
          headers: { "Accept": "application/json", "Referer": referer }
        });
        if (!statusResponse.ok) {
          lastJobStatus = "job-status endpoint returned HTTP " + statusResponse.status;
          continue;
        }
        let statusData = {};
        try { statusData = await statusResponse.json(); } catch {
          lastJobStatus = "job-status endpoint returned invalid JSON";
          continue;
        }
        const jobs = Array.isArray(statusData.jobs) ? statusData.jobs :
          Array.isArray(statusData.data?.jobs) ? statusData.data.jobs :
          Array.isArray(statusData) ? statusData : [];
        const job = jobs.find(item =>
          String(item.jobId ?? item.job_id ?? item.id) === String(jobId)
        );
        if (!job) {
          lastJobStatus = "conversion job not present in job list";
          continue;
        }
        const state = String(job.status || job.state || "").toLowerCase();
        lastJobStatus = state || "unknown";
        if (["error", "failed", "failure"].includes(state)) {
          const detail = cleanText(job.message || job.error || "");
          return send(res, 502, "Z-Library " + format.toUpperCase() + " conversion failed. " +
            (detail || "The conversion job reported an error."));
        }
        if (["ok", "success", "completed", "complete", "done"].includes(state)) {
          let convertedHref = job.downloadUrl || job.download_url || job.url || "";
          const message = String(job.message || job.html || "");
          if (!convertedHref) {
            const hrefMatch = message.match(/href\s*=\s*["']([^"']*\/dl\/[^"']+)["']/i);
            const pathMatch = message.match(/\/dl\/[A-Za-z0-9_-]+(?:\?[^"'\s<]*)?/i);
            convertedHref = hrefMatch ? decode(hrefMatch[1]) : (pathMatch ? decode(pathMatch[0]) : "");
          }
          if (convertedHref) {
            completedJob = { ...job, downloadUrl: convertedHref };
            break;
          }
          lastJobStatus = "job completed but returned no converted-file URL";
        }
      }
      if (!completedJob) {
        return send(res, 504, "Z-Library " + format.toUpperCase() +
          " conversion did not return a file within 60 seconds (last status: " + lastJobStatus + ").");
      }

      let downloadTarget;
      try { downloadTarget = new URL(decode(completedJob.downloadUrl), base); }
      catch { return send(res, 502, "Z-Library returned an unreadable converted-file URL."); }
      if (downloadTarget.origin !== base || !/^\/dl\/[A-Za-z0-9_-]+$/.test(downloadTarget.pathname)) {
        return send(res, 502, "Z-Library returned an invalid converted-file URL.");
      }
      const download = await upstream(downloadTarget.href, process.env, {
        headers: { "Referer": referer }
      });
      if (!download.ok) {
        return send(res, 502, "Converted " + format.toUpperCase() + " file download failed: HTTP " +
          download.status + ".");
      }
      const contentType = download.headers.get("content-type") || "";
      if (/text\/html|application\/json/i.test(contentType)) {
        const diagnostic = cleanText((await download.clone().text()).slice(0, 1200));
        return send(res, 502, "Z-Library returned a web page instead of the converted " +
          format.toUpperCase() + " file. " + (diagnostic || "The response was HTML/JSON."));
      }
      const headers = {
        "Content-Type": formatMime(format),
        "Cache-Control": "no-store",
        "Content-Disposition": 'attachment; filename="' +
          (bookPath.split("/").pop().replace(/\.html$/i, "") || "book") + "." + format + '"'
      };
      const length = download.headers.get("content-length");
      if (length) headers["Content-Length"] = length;
      res.writeHead(200, headers);
      if (download.body) Readable.fromWeb(download.body).pipe(res);
      else res.end();
      return;
    }

    if (u.pathname === "/opds/download") {
      const path = u.searchParams.get("path") || "";
      const bookPath = u.searchParams.get("book") || "";
      let target;
      try { target = new URL(path, base); } catch { return send(res, 400, "Invalid download path."); }
      if (target.origin !== base || !/^\/dl\/[A-Za-z0-9_-]+$/.test(target.pathname) ||
          (bookPath && !allowedBookPath(bookPath))) return send(res, 400, "Invalid download path.");
      const downloadHeaders = bookPath ? { "Referer": base + bookPath } : {};
      const response = await upstream(target.href, process.env, { method: "GET", headers: downloadHeaders });
      if (!response.ok) return send(res, 502, "Download failed: HTTP " + response.status + ".");
      const headers = {
        "Content-Type": response.headers.get("content-type") || "application/octet-stream",
        "Cache-Control": "no-store"
      };
      const length = response.headers.get("content-length");
      const disposition = response.headers.get("content-disposition");
      if (length) headers["Content-Length"] = length;
      if (disposition) headers["Content-Disposition"] = disposition;
      res.writeHead(200, headers);
      if (response.body) Readable.fromWeb(response.body).pipe(res);
      else res.end();
      return;
    }

    return send(res, 404, "Not found");
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    return send(res, 502, message);
  }
});

module.exports = { server };
