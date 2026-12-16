require("dotenv").config();

const axios = require("axios");
const cheerio = require("cheerio");
const mysql = require("mysql2/promise");
const { findPhoneNumbersInText } = require("libphonenumber-js");

const MAX_WEBSITES = 100;

const SEARCH_QUERIES = [
  '"powered by Shopify" "India" "contact"',
  '"cdn.shopify.com" "India" "contact"',
  '"shopify-section" "India" "contact"',
  '"new arrivals" "India" "contact" "Shopify"',
  '"online store" "India" "powered by Shopify"',
  '"clothing brand" "India" "powered by Shopify"',
  '"jewellery brand" "India" "powered by Shopify"',
  '"home decor" "India" "powered by Shopify"',
  '"organic products" "India" "powered by Shopify"',
  '"handmade products" "India" "powered by Shopify"',
  '"skincare brand" "India" "powered by Shopify"',
  '"fashion store" "India" "powered by Shopify"',
];

const CONTACT_PATHS = [
  "",
  "/contact",
  "/contact-us",
  "/about",
  "/about-us",
  "/pages/contact",
  "/pages/contact-us",
  "/pages/about-us",
  "/pages/about",
  "/pages/contact-us-1",
];

async function db() {
  return mysql.createConnection({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });
}

function getRootDomain(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

function cleanWebsiteUrl(url) {
  if (!url) return null;

  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.hostname.replace(/^www\./, "")}`;
  } catch {
    return null;
  }
}

function isAllowedWebsite(url) {
  if (!url) return false;

  const blocked = [
    "google.com",
    "facebook.com",
    "instagram.com",
    "linkedin.com",
    "youtube.com",
    "twitter.com",
    "x.com",
    "amazon.in",
    "amazon.com",
    "flipkart.com",
    "justdial.com",
    "indiamart.com",
    "tradeindia.com",
    "wikipedia.org",
    "builtwith.com",
    "shopify.com",
  ];

  return !blocked.some((site) => url.includes(site));
}

async function getWebsitesFromSerpApi() {
  const websites = new Set();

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
  tbs: "qdr:d", // last month results
},
        timeout: 20000,
      });

      const results = response.data.organic_results || [];

      for (const result of results) {
        const link = result.link;

        if (!isAllowedWebsite(link)) continue;

        const cleanUrl = cleanWebsiteUrl(link);
        const domain = getRootDomain(link);

        if (!cleanUrl || !domain) continue;

        websites.add(cleanUrl);
      }
    } catch (error) {
      console.log("Search skipped:", error.message);
    }
  }

  return [...websites].slice(0, MAX_WEBSITES);
}

async function isShopifyStore(websiteUrl) {
  try {
    const response = await axios.get(websiteUrl, {
      timeout: 15000,
      headers: {
        "User-Agent": "Mozilla/5.0",
      },
    });

    const html = response.data.toLowerCase();

    return (
      html.includes("cdn.shopify.com") ||
      html.includes("shopify-section") ||
      html.includes("myshopify.com") ||
      html.includes("shopify.theme")
    );
  } catch {
    return false;
  }
}

async function extractContactFromWebsite(websiteUrl) {
  const baseUrl = websiteUrl.replace(/\/$/, "");

  for (const path of CONTACT_PATHS) {
    const pageUrl = baseUrl + path;

    try {
      console.log("Checking:", pageUrl);

      const response = await axios.get(pageUrl, {
        timeout: 15000,
        headers: {
          "User-Agent": "Mozilla/5.0",
        },
      });

      const html = response.data;
      const $ = cheerio.load(html);

      const emails = [...new Set(
        html.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || []
      )];

      const telLinks = [];

      $("a[href^='tel:']").each((_, el) => {
        const href = $(el).attr("href");
        if (href) telLinks.push(href.replace("tel:", "").trim());
      });

      $("a[href*='wa.me'], a[href*='whatsapp']").each((_, el) => {
        const href = $(el).attr("href");
        const match = href && href.match(/(\+?91)?[6-9]\d{9}/);
        if (match) telLinks.push(match[0]);
      });

      const text = $("body").text().replace(/\s+/g, " ");

      const phoneCandidates = [];

      for (const match of findPhoneNumbersInText(text, "IN")) {
        const number = match.number.number;

        if (!/^(\+91)?[6-9]\d{9}$/.test(number)) continue;

        const start = Math.max(0, match.startsAt - 80);
        const end = Math.min(text.length, match.endsAt + 80);
        const nearbyText = text.slice(start, end).toLowerCase();

        let score = 1;

        if (nearbyText.includes("phone")) score += 5;
        if (nearbyText.includes("call")) score += 5;
        if (nearbyText.includes("mobile")) score += 5;
        if (nearbyText.includes("contact")) score += 4;
        if (nearbyText.includes("whatsapp")) score += 6;
        if (nearbyText.includes("customer")) score += 3;
        if (nearbyText.includes("support")) score += 3;

        if (nearbyText.includes("gst")) score -= 5;
        if (nearbyText.includes("pincode")) score -= 5;
        if (nearbyText.includes("pin code")) score -= 5;
        if (nearbyText.includes("order")) score -= 4;
        if (nearbyText.includes("tracking")) score -= 4;

        phoneCandidates.push({
          number,
          score,
        });
      }

      for (const raw of telLinks) {
        const cleaned = raw.replace(/[^\d+]/g, "");

        let number = cleaned;

        if (/^[6-9]\d{9}$/.test(cleaned)) {
          number = `+91${cleaned}`;
        }

        if (/^\+91[6-9]\d{9}$/.test(number)) {
          phoneCandidates.push({
            number,
            score: 20,
          });
        }
      }

      const uniquePhones = [];

      for (const candidate of phoneCandidates) {
        if (!uniquePhones.find((p) => p.number === candidate.number)) {
          uniquePhones.push(candidate);
        }
      }

      uniquePhones.sort((a, b) => b.score - a.score);

      const phone = uniquePhones.length ? uniquePhones[0].number : null;
      const email = emails.length ? emails[0] : null;

      if (phone || email) {
        console.log("Phone candidates:", uniquePhones);
        return {
          phone,
          email,
          source_url: pageUrl,
        };
      }
    } catch {
      continue;
    }
  }

  return {
    phone: null,
    email: null,
    source_url: null,
  };
} 

async function leadExists(websiteUrl) {
  const connection = await db();

  const [rows] = await connection.execute(
    "SELECT id FROM leads WHERE website_url = ? LIMIT 1",
    [websiteUrl]
  );

  await connection.end();

  return rows.length > 0;
}

async function saveLead(lead) {
  const connection = await db();

  await connection.execute(
    `
    INSERT INTO leads
    (business_name, category, website_url, phone, email, source_url, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    [
      lead.business_name,
      lead.category,
      lead.website_url,
      lead.phone,
      lead.email,
      lead.source_url,
      "new",
    ]
  );

  await connection.end();
}

async function processWebsite(websiteUrl) {
  const domain = getRootDomain(websiteUrl);

  if (!domain) return;

  if (await leadExists(websiteUrl)) {
    console.log("Already exists:", websiteUrl);
    return;
  }

  const shopify = await isShopifyStore(websiteUrl);

  if (!shopify) {
    console.log("Not Shopify:", websiteUrl);
    return;
  }

  const contact = await extractContactFromWebsite(websiteUrl);

  if (!contact.phone && !contact.email) {
    console.log("No contact found:", websiteUrl);
    return;
  }

  await saveLead({
    business_name: domain,
    category: "New Shopify Store India",
    website_url: websiteUrl,
    phone: contact.phone,
    email: contact.email,
    source_url: contact.source_url,
  });

  console.log("✅ Saved:", domain, contact.phone, contact.email);
}

async function run() {
  console.log("Collecting new Shopify stores in India...");

  const websites = await getWebsitesFromSerpApi();

  console.log("\nFound websites:", websites.length);
  console.log(websites);

  for (const website of websites) {
    await processWebsite(website);
  }

  console.log("\n✅ Done");
}

run().catch((error) => {
  console.error("Main Error:", error.message);
});
