const fs = require("node:fs/promises");
const path = require("node:path");
const cheerio = require("cheerio");

const BASE_URL = "https://maslinescu.ro";
const DEFAULT_START_PAGE = 1;
const DEFAULT_END_PAGE = 23;
const DEFAULT_OUTPUT = "maslinescu-products.csv";
const DEFAULT_CONCURRENCY = 6;

function parseArgs(argv) {
  const options = {
    startPage: DEFAULT_START_PAGE,
    endPage: DEFAULT_END_PAGE,
    output: DEFAULT_OUTPUT,
    concurrency: DEFAULT_CONCURRENCY,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];

    if (arg === "--start-page" && next) {
      options.startPage = Number(next);
      index += 1;
      continue;
    }

    if (arg === "--end-page" && next) {
      options.endPage = Number(next);
      index += 1;
      continue;
    }

    if (arg === "--output" && next) {
      options.output = next;
      index += 1;
      continue;
    }

    if (arg === "--concurrency" && next) {
      options.concurrency = Number(next);
      index += 1;
      continue;
    }
  }

  if (!Number.isInteger(options.startPage) || options.startPage < 1) {
    throw new Error("--start-page must be an integer >= 1");
  }

  if (!Number.isInteger(options.endPage) || options.endPage < options.startPage) {
    throw new Error("--end-page must be an integer >= --start-page");
  }

  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("--concurrency must be an integer >= 1");
  }

  return options;
}

function buildListingUrl(pageNumber) {
  if (pageNumber === 1) {
    return `${BASE_URL}/magazin/`;
  }

  return `${BASE_URL}/magazin/page/${pageNumber}/`;
}

function normalizeText(value) {
  return value.replace(/\s+/g, " ").trim();
}

function parseNumericValue(value) {
  if (!value) {
    return null;
  }

  const match = String(value).replace(",", ".").match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : null;
}

function parseLeiPrice(value) {
  if (!value) {
    return null;
  }

  const priceString = normalizeText(String(value));
  const integerPart = priceString.split(",")[0];
  const digitsOnly = integerPart.replace(/\D/g, "");

  if (!digitsOnly) {
    return null;
  }

  return Number(digitsOnly);
}

function isValidPrice(value) {
  return Number.isInteger(value) && value > 0;
}

function choosePrice(...candidates) {
  for (const candidate of candidates) {
    if (isValidPrice(candidate)) {
      return candidate;
    }
  }

  return null;
}

function extractLastNonUnitLeiPrice(value) {
  if (!value) {
    return null;
  }

  const normalizedValue = normalizeText(String(value));
  const matches = [...normalizedValue.matchAll(/(\d[\d.]*)\s*,\s*\d+\s*lei(?!\s*\/)/gi)];

  if (matches.length === 0) {
    return null;
  }

  for (let index = matches.length - 1; index >= 0; index -= 1) {
    const parsedPrice = parseLeiPrice(matches[index][0]);
    if (isValidPrice(parsedPrice)) {
      return parsedPrice;
    }
  }

  return null;
}

async function fetchHtml(url) {
  const response = await fetch(url, {
    headers: {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
      accept: "text/html,application/xhtml+xml",
    },
  });

  if (!response.ok) {
    throw new Error(`Request failed for ${url}: ${response.status} ${response.statusText}`);
  }

  return response.text();
}

function isProductUrl(urlString) {
  try {
    const url = new URL(urlString);

    if (url.origin !== BASE_URL) {
      return false;
    }

    const pathname = url.pathname.replace(/\/+$/, "/");

    if (!pathname.startsWith("/magazin/")) {
      return false;
    }

    if (pathname === "/magazin/" || pathname.includes("/page/")) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function extractProductLinks(html) {
  const $ = cheerio.load(html);
  const urls = new Set();
  const selectors = [
    ".product-link",
    "h2 a[href]",
    "h3 a[href]",
  ];

  for (const selector of selectors) {
    $(selector).each((_, element) => {
      const rawHref = $(element).attr("href");
      if (!rawHref) {
        return;
      }

      const absoluteUrl = new URL(rawHref, BASE_URL).toString();
      if (isProductUrl(absoluteUrl)) {
        urls.add(absoluteUrl);
      }
    });

    if (urls.size > 0) {
      break;
    }
  }

  return [...urls];
}

function extractListingProducts(html) {
  const $ = cheerio.load(html);
  const products = new Map();

  $("li[data-product_id]").each((_, element) => {
    const card = $(element);
    const rawHref = card.find("a.product-link[href]").first().attr("href");

    if (!rawHref) {
      return;
    }

    const absoluteUrl = new URL(rawHref, BASE_URL).toString();
    if (!isProductUrl(absoluteUrl)) {
      return;
    }

    const stockState = normalizeText(card.attr("data-stock") || "").toLowerCase();
    const cardText = normalizeText(card.text()).toLowerCase();
    const outOfStock =
      stockState === "outofstock" || cardText.includes("stoc epuizat");
    const price = extractLastNonUnitLeiPrice(card.text());

    products.set(absoluteUrl, {
      url: absoluteUrl,
      outOfStock,
      price,
    });
  });

  if (products.size === 0) {
    for (const url of extractProductLinks(html)) {
      products.set(url, {
        url,
        outOfStock: false,
        price: null,
      });
    }
  }

  return [...products.values()];
}

function assignDetail(details, key, value) {
  if (!key) {
    return;
  }

  if (!(key in details)) {
    details[key] = value;
    return;
  }

  if (Array.isArray(details[key])) {
    details[key].push(value);
    return;
  }

  details[key] = [details[key], value];
}

function extractFlavorProfile($) {
  const flavors = {};

  $("canvas.flavor").each((_, element) => {
    const block = $(element).closest("div");
    const label = normalizeText(block.find("span").last().text()).toLowerCase();

    if (!["fructat", "amar", "picant"].includes(label)) {
      return;
    }

    const canvasValue = $(element).attr("data-value");
    const visibleValue = normalizeText(block.find("label").first().text());
    const numericValue = parseNumericValue(canvasValue) ?? parseNumericValue(visibleValue);

    if (numericValue !== null) {
      flavors[label] = numericValue;
    }
  });

  return flavors;
}

function getHtmlBeforeDetails(html) {
  const detailsIndex = html.search(/<section[^>]+id=["']details["'][^>]*>/i);
  if (detailsIndex === -1) {
    return html;
  }

  return html.slice(0, detailsIndex);
}

function extractPagePrice(html) {
  const leadingHtml = getHtmlBeforeDetails(html);
  const $ = cheerio.load(leadingHtml);
  const title = normalizeText($("h1.text-2xl, h1").first().text());
  const leadingText = normalizeText($.root().text());

  if (!title) {
    return extractLastNonUnitLeiPrice(leadingText);
  }

  const titleIndex = leadingText.indexOf(title);
  if (titleIndex === -1) {
    return extractLastNonUnitLeiPrice(leadingText);
  }

  return extractLastNonUnitLeiPrice(leadingText.slice(titleIndex + title.length));
}

function isOutOfStock(html, listingOutOfStock = false) {
  if (listingOutOfStock) {
    return true;
  }

  const leadingText = normalizeText(cheerio.load(getHtmlBeforeDetails(html)).root().text())
    .toLowerCase();

  if (
    leadingText.includes("în stoc mai sunt") ||
    leadingText.includes("adaugă în coș") ||
    leadingText.includes("adauga in cos")
  ) {
    return false;
  }

  if (
    leadingText.includes("stoc epuizat") ||
    leadingText.includes("vezi produse similare") ||
    leadingText.includes("revine în stoc") ||
    leadingText.includes("revine in stoc")
  ) {
    return true;
  }

  return false;
}

function extractProduct(html, url, listingOutOfStock = false, listingPrice = null) {
  const $ = cheerio.load(html);
  const title =
    normalizeText($("h1.text-2xl").first().text()) ||
    normalizeText($("h1").first().text());
  const details = {};
  const flavors = extractFlavorProfile($);
  const pagePrice = extractPagePrice(html);

  $("section#details table tr").each((_, row) => {
    const key = normalizeText($(row).find("th").first().text());
    const value = normalizeText($(row).find("td").first().text());

    if (key && value) {
      assignDetail(details, key, value);
    }
  });

  return {
    url,
    title,
    price: choosePrice(pagePrice, listingPrice),
    out_of_stock: isOutOfStock(html, listingOutOfStock),
    details,
    fructat: flavors.fructat,
    amar: flavors.amar,
    picant: flavors.picant,
  };
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;

      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );

  await Promise.all(workers);
  return results;
}

function stringifyCell(value) {
  if (value === undefined || value === null) {
    return "";
  }

  const normalizedValue = Array.isArray(value) ? value.join(" | ") : String(value);
  return `"${normalizedValue.replace(/"/g, '""')}"`;
}

function buildCsv(products) {
  const fixedColumns = ["url", "title", "price", "out_of_stock", "fructat", "amar", "picant"];
  const detailColumns = [];
  const seenDetailColumns = new Set();

  for (const product of products) {
    for (const key of Object.keys(product.details)) {
      if (seenDetailColumns.has(key)) {
        continue;
      }

      seenDetailColumns.add(key);
      detailColumns.push(key);
    }
  }

  const columns = [...fixedColumns, ...detailColumns];
  const rows = [columns.map(stringifyCell).join(",")];

  for (const product of products) {
    const row = columns.map((column) => {
      if (column in product) {
        return stringifyCell(product[column]);
      }

      return stringifyCell(product.details[column]);
    });

    rows.push(row.join(","));
  }

  // Excel on Windows reads UTF-8 CSVs more reliably with a BOM.
  return `\ufeff${rows.join("\n")}\n`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const listingUrls = [];

  for (let pageNumber = options.startPage; pageNumber <= options.endPage; pageNumber += 1) {
    listingUrls.push(buildListingUrl(pageNumber));
  }

  const productListingState = new Map();

  for (const listingUrl of listingUrls) {
    console.log(`Listing: ${listingUrl}`);
    const listingHtml = await fetchHtml(listingUrl);

    for (const product of extractListingProducts(listingHtml)) {
      const previous = productListingState.get(product.url);

      productListingState.set(product.url, {
        url: product.url,
        outOfStock: previous?.outOfStock || product.outOfStock || false,
        price: choosePrice(previous?.price, product.price),
      });
    }
  }

  const productUrls = [...productListingState.keys()];
  console.log(`Found ${productUrls.length} unique product URLs`);

  const products = await mapWithConcurrency(
    productUrls,
    options.concurrency,
    async (productUrl, index) => {
      console.log(`Product ${index + 1}/${productUrls.length}: ${productUrl}`);
      const productHtml = await fetchHtml(productUrl);
      return extractProduct(
        productHtml,
        productUrl,
        productListingState.get(productUrl)?.outOfStock || false,
        choosePrice(productListingState.get(productUrl)?.price),
      );
    },
  );

  const outputPath = path.resolve(process.cwd(), options.output);
  await fs.writeFile(outputPath, buildCsv(products), "utf8");

  console.log(`Saved ${products.length} products to ${outputPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
