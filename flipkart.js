require("dotenv").config();

const axios = require("axios");
const cheerio = require("cheerio");
const mysql = require("mysql2/promise");
const { findPhoneNumbersInText } = require("libphonenumber-js");

const SEARCH_QUERIES = [
  'site:flipkart.com/p "Sold by" mobile smartphone',
  'site:flipkart.com/p "Sold by" laptop electronics',
  'site:flipkart.com/p "Sold by" home decor furniture',
  'site:flipkart.com/p "Sold by" fashion clothing',
  'site:flipkart.com/p "Sold by" kitchen appliances',
  'site:flipkart.com/p "Sold by" smartwatch gadget',
  'site:flipkart.com/p "Sold by" headphones speaker',
  'site:flipkart.com/p "Sold by" beauty skincare',
  'site:flipkart.com/p "Sold by" trending accessories',
];

// URL path segments that indicate blocked categories
const BLOCKED_URL_SEGMENTS = [
  "/books/",
  "/ebooks/",
  "/stationery/",
  "/magazines/",
  "/music-cds/",
  "/movies-dvds/",
  "/toys/",
  "/baby-care/",
  "/grocery/",
  "/pet-supplies/",
];

// Title keywords that indicate blocked categories
const BLOCKED_TITLE_KEYWORDS = [
  "book",
  "novel",
  "paperback",
  "hardcover",
  "edition",
  "author",
  "magazine",
  "comic",
  "dvd",
  "blu-ray",
  "cd",
  "grocery",
  "baby food",
];

function isBlockedCategory(url, title) {
  const lowerUrl = (url || "").toLowerCase();
  const lowerTitle = (title || "").toLowerCase();

  if (BLOCKED_URL_SEGMENTS.some((seg) => lowerUrl.includes(seg))) return true;
  if (BLOCKED_TITLE_KEYWORDS.some((kw) => lowerTitle.includes(kw))) return true;

  return false;
}

const CONTACT_PATHS = [
  "",
  "/contact",
  "/contact-us",
  "/about",
  "/about-us",
  "/pages/contact",
  "/pages/contact-us",
  "/pages/about",
  "/pages/about-us",
];

async function db() {
  return mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
}

function cleanUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.searchParams.delete("ref");
    parsed.searchParams.delete("pid");
    parsed.searchParams.delete("affid");
    return parsed.toString();
  } catch {
    return null;
  }
}

function cleanDomainUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname.replace(/^www\./, "")}`;
  } catch {
    return null;
  }
}

function normalizePhone(phone) {
  if (!phone) return null;
  let cleaned = String(phone).replace(/[^\d+]/g, "");

  if (/^[6-9]\d{9}$/.test(cleaned)) cleaned = `+91${cleaned}`;
  if (/^91[6-9]\d{9}$/.test(cleaned)) cleaned = `+${cleaned}`;
  if (/^\+91[6-9]\d{9}$/.test(cleaned)) return cleaned;

  return null;
}

function isBlockedUrl(url) {
  if (!url) return true;
  const blocked = [
    "google.com",
    "facebook.com",
    "instagram.com",
    "linkedin.com",
    "youtube.com",
    "twitter.com",
    "x.com",
    "amazon.in",
    "justdial.com",
    "indiamart.com",
    "tradeindia.com",
    "seller.flipkart.com",
    "flipkart.com",
  ];
  const lower = url.toLowerCase();
  return blocked.some((site) => lower.includes(site));
}

// Extract seller name from Flipkart product page HTML
async function extractSellerFromFlipkartPage(productUrl) {
  try {
    console.log("Fetching Flipkart page:", productUrl);
    const response = await axios.get(productUrl, {
      timeout: 15000,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
        "Accept-Language": "en-IN,en;q=0.9",
      },
    });

    const $ = cheerio.load(response.data);

    // Flipkart seller name selectors (may change; check periodically)
    const sellerSelectors = [
      'a[href*="/seller?"]',
      "span._2VI4lI", // seller name span (class may change)
      "div._29NnPo a", // sold by link
      "div.ZqtVEl a",
      'div[class*="seller"] a',
    ];

    for (const selector of sellerSelectors) {
      const el = $(selector).first();
      if (el.length && el.text().trim()) {
        return el.text().trim();
      }
    }

    // Fallback: regex on raw HTML
    const match = response.data.match(/Sold\s+by\s+<[^>]+>([^<]{3,60})<\/a>/i);
    if (match) return match[1].trim();

    // Another fallback: text search
    const bodyText = $("body").text();
    const textMatch = bodyText.match(
      /Sold\s+by\s+([A-Z][A-Za-z0-9 &.,'()-]{2,50})/,
    );
    if (textMatch) return textMatch[1].trim();

    return null;
  } catch (err) {
    console.log("Flipkart page fetch failed:", err.message);
    return null;
  }
}

async function leadExists(flipkartUrl, websiteUrl, phone, email) {
  const connection = await db();
  const [rows] = await connection.execute(
    `SELECT id FROM flipkart_leads
     WHERE flipkart_url = ?
     OR website_url = ?
     OR phone = ?
     OR email = ?
     LIMIT 1`,
    [flipkartUrl || "", websiteUrl || "", phone || "", email || ""],
  );
  await connection.end();
  return rows.length > 0;
}

async function saveLead(lead) {
  const connection = await db();
  await connection.execute(
    `INSERT INTO flipkart_leads
     (business_name, category, flipkart_url, website_url, phone, email, source_url, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      lead.business_name,
      lead.category,
      lead.flipkart_url,
      lead.website_url,
      lead.phone,
      lead.email,
      lead.source_url,
      lead.status,
    ],
  );
  await connection.end();
}

async function getFlipkartResultsFromSerpApi() {
  const leads = [];

  for (const query of SEARCH_QUERIES) {
    console.log("\nSearching:", query);
    try {
      const response = await axios.get("https://serpapi.com/search.json", {
        params: {
          engine: "google",
          q: query,
          api_key: process.env.SERPAPI_KEY,
          gl: "in",
          hl: "en",
          num: 20,
        },
        timeout: 20000,
      });

      const results = response.data.organic_results || [];

      for (const result of results) {
        const link = cleanUrl(result.link);
        const title = result.title || "Flipkart India Seller";

        if (!link) continue;
        if (!link.includes("flipkart.com")) continue;
        if (
          link.includes("/search?") ||
          link.includes("/l/") ||
          link.includes("seller.flipkart.com")
        )
          continue;

        const cleanTitle = title
          .replace("Flipkart:", "")
          .replace("Buy", "")
          .trim();

        // Skip books, media, grocery etc.
        if (isBlockedCategory(link, cleanTitle)) {
          console.log("Skipped (blocked category):", cleanTitle);
          continue;
        }

        leads.push({
          title: cleanTitle,
          flipkart_url: link,
        });
      }
    } catch (error) {
      console.log("Search skipped:", error.message);
    }
  }

  // Deduplicate by URL
  const unique = [];
  for (const lead of leads) {
    if (!unique.find((item) => item.flipkart_url === lead.flipkart_url)) {
      unique.push(lead);
    }
  }

  return unique;
}

async function searchOfficialWebsite(businessName) {
  if (!businessName) return null;
  const query = `"${businessName}" official website contact India -flipkart -amazon -indiamart -justdial`;
  console.log("Searching official website:", query);

  try {
    const response = await axios.get("https://serpapi.com/search.json", {
      params: {
        engine: "google",
        q: query,
        api_key: process.env.SERPAPI_KEY,
        gl: "in",
        hl: "en",
        num: 10,
      },
      timeout: 20000,
    });

    const results = response.data.organic_results || [];

    for (const result of results) {
      const link = result.link;
      if (!link) continue;
      if (isBlockedUrl(link)) continue;
      return cleanDomainUrl(link);
    }
  } catch (error) {
    console.log("Official website search skipped:", error.message);
  }

  return null;
}

async function extractContactFromWebsite(websiteUrl) {
  if (!websiteUrl) return { phone: null, email: null, source_url: null };

  const baseUrl = websiteUrl.replace(/\/$/, "");

  for (const path of CONTACT_PATHS) {
    const pageUrl = baseUrl + path;
    try {
      console.log("Checking:", pageUrl);
      const response = await axios.get(pageUrl, {
        timeout: 15000,
        headers: { "User-Agent": "Mozilla/5.0" },
      });

      const html = response.data;
      const $ = cheerio.load(html);

      const emails = [
        ...new Set(
          html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [],
        ),
      ].map((e) => e.toLowerCase());

      const phoneCandidates = [];

      $("a[href^='tel:']").each((_, el) => {
        const phone = normalizePhone($(el).attr("href"));
        if (phone) phoneCandidates.push(phone);
      });

      $("a[href*='wa.me'], a[href*='whatsapp']").each((_, el) => {
        const href = $(el).attr("href");
        const match = href && href.match(/(\+?91)?[6-9]\d{9}/);
        if (match) {
          const phone = normalizePhone(match[0]);
          if (phone) phoneCandidates.push(phone);
        }
      });

      const text = $("body").text().replace(/\s+/g, " ");
      for (const match of findPhoneNumbersInText(text, "IN")) {
        const phone = normalizePhone(match.number.number);
        if (phone) phoneCandidates.push(phone);
      }

      const uniquePhones = [...new Set(phoneCandidates)];

      if (uniquePhones.length || emails.length) {
        return {
          phone: uniquePhones[0] || null,
          email: emails[0] || null,
          source_url: pageUrl,
        };
      }
    } catch {
      continue;
    }
  }

  return { phone: null, email: null, source_url: null };
}

async function processLead(lead) {
  // Try to get seller name from Flipkart product page
  const sellerName = await extractSellerFromFlipkartPage(lead.flipkart_url);
  const businessName = sellerName || lead.title;

  console.log("\nProcessing seller:", businessName);

  const officialWebsite = await searchOfficialWebsite(businessName);

  let phone = null;
  let email = null;
  let sourceUrl = lead.flipkart_url;
  let websiteUrl = officialWebsite || null;

  if (officialWebsite) {
    const contact = await extractContactFromWebsite(officialWebsite);
    phone = contact.phone;
    email = contact.email;
    sourceUrl = contact.source_url || lead.flipkart_url;
  }

  if (await leadExists(lead.flipkart_url, websiteUrl, phone, email)) {
    console.log("Already exists:", businessName);
    return;
  }

  await saveLead({
    business_name: businessName,
    category: "Flipkart Seller India",
    flipkart_url: lead.flipkart_url,
    website_url: websiteUrl,
    phone,
    email,
    source_url: sourceUrl,
    status: phone ? "new" : "no_phone",
  });

  console.log("✅ Saved:", businessName, phone || "No phone");
}

async function run() {
  console.log("Collecting Flipkart India seller leads...");

  const leads = await getFlipkartResultsFromSerpApi();
  console.log("\nFound Flipkart leads:", leads.length);

  for (const lead of leads) {
    await processLead(lead);
  }

  console.log("\n✅ Done");
}

run().catch((error) => {
  console.error("Main Error:", error.message);
});
