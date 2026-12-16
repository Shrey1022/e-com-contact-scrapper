require("dotenv").config();

const axios = require("axios");
const cheerio = require("cheerio");
const mysql = require("mysql2/promise");
const { findPhoneNumbersInText } = require("libphonenumber-js");

const SEARCH_QUERIES = [
  'site:amazon.in "Sold by" electronics gadget',
  'site:amazon.in "Sold by" smartphone mobile',
  'site:amazon.in "Sold by" home decor furniture',
  'site:amazon.in "Sold by" fashion clothing apparel',
  'site:amazon.in "Sold by" kitchen appliances',
  'site:amazon.in "Sold by" smartwatch wearable',
  'site:amazon.in "Sold by" headphones speaker audio',
  'site:amazon.in "Sold by" beauty skincare cosmetics',
  'site:amazon.in "Sold by" trending accessories',
];

// URL path segments that indicate blocked categories
const BLOCKED_URL_SEGMENTS = [
  "/books/",
  "/ebooks/",
  "/kindle/",
  "/magazines/",
  "/music/",
  "/movies/",
  "/dvd/",
  "/blu-ray/",
  "/grocery/",
  "/baby/",
  "/pet-supplies/",
  "/toys/",
  "/stationery/",
];

// Title keywords that indicate blocked categories
const BLOCKED_TITLE_KEYWORDS = [
  "book", "novel", "paperback", "hardcover", "edition", "volume",
  "author", "magazine", "comic", "dvd", "blu-ray", " cd ", "grocery",
  "baby food", "kindle edition",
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
    parsed.searchParams.delete("tag");
    parsed.searchParams.delete("ref");
    parsed.searchParams.delete("psc");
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
    "flipkart.com",
    "justdial.com",
    "indiamart.com",
    "tradeindia.com",
    "sellercentral.amazon.in",
    "sell.amazon.in",
    "services.amazon.in",
  ];
  const lower = url.toLowerCase();
  return blocked.some((site) => lower.includes(site));
}

async function leadExists(amazonUrl, websiteUrl, phone, email) {
  const connection = await db();
  const [rows] = await connection.execute(
    `SELECT id FROM amazon_leads
     WHERE amazon_url = ?
     OR website_url = ?
     OR phone = ?
     OR email = ?
     LIMIT 1`,
    [amazonUrl || "", websiteUrl || "", phone || "", email || ""]
  );
  await connection.end();
  return rows.length > 0;
}

async function saveLead(lead) {
  const connection = await db();
  await connection.execute(
    `INSERT INTO amazon_leads
     (business_name, category, amazon_url, website_url, phone, email, source_url, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      lead.business_name,
      lead.category,
      lead.amazon_url,
      lead.website_url,
      lead.phone,
      lead.email,
      lead.source_url,
      lead.status,
    ]
  );
  await connection.end();
}

async function getAmazonResultsFromSerpApi() {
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
        const title = result.title || "Amazon India Seller";

        if (!link) continue;
        if (!link.includes("amazon.in")) continue;
        if (isBlockedUrl(link)) continue;

        const cleanTitle = title.replace("Amazon.in:", "").trim();

        // Skip books, media, grocery etc.
        if (isBlockedCategory(link, cleanTitle)) {
          console.log("Skipped (blocked category):", cleanTitle);
          continue;
        }

        leads.push({
          business_name: cleanTitle,
          amazon_url: link,
        });
      }
    } catch (error) {
      console.log("Search skipped:", error.message);
    }
  }

  const unique = [];
  for (const lead of leads) {
    if (!unique.find((item) => item.amazon_url === lead.amazon_url)) {
      unique.push(lead);
    }
  }

  return unique;
}

async function searchOfficialWebsite(businessName) {
  if (!businessName) return null;
  const query = `"${businessName}" official website contact India -amazon -flipkart -indiamart -justdial`;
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
      if (link.includes("amazon.in")) continue;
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
          html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []
        ),
      ].map((email) => email.toLowerCase());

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
  const officialWebsite = await searchOfficialWebsite(lead.business_name);

  let phone = null;
  let email = null;
  let sourceUrl = lead.amazon_url;
  let websiteUrl = officialWebsite || null;

  if (officialWebsite) {
    const contact = await extractContactFromWebsite(officialWebsite);
    phone = contact.phone;
    email = contact.email;
    sourceUrl = contact.source_url || lead.amazon_url;
  }

  if (await leadExists(lead.amazon_url, websiteUrl, phone, email)) {
    console.log("Already exists:", lead.business_name);
    return;
  }

  await saveLead({
    business_name: lead.business_name,
    category: "Amazon Seller India",
    amazon_url: lead.amazon_url,
    website_url: websiteUrl,
    phone,
    email,
    source_url: sourceUrl,
    status: phone ? "new" : "no_phone",
  });

  console.log("✅ Saved:", lead.business_name, phone || "No phone");
}

async function run() {
  console.log("Collecting Amazon India seller leads...");

  const leads = await getAmazonResultsFromSerpApi();
  console.log("\nFound Amazon leads:", leads.length);

  for (const lead of leads) {
    await processLead(lead);
  }

  console.log("\n✅ Done");
}

run().catch((error) => {
  console.error("Main Error:", error.message);
});