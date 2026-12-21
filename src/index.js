const DEFAULT_UPSTREAM_URLS = [
  "https://necro.dpdns.org",
  // Add hot-swap fallback URLs here, or override via env.UPSTREAM_URLS
];

const DEFAULT_ALLOWED_ORIGINS = [
  "https://necro.dpdns.org",
  // Add your allowed website origins (scheme + host, no trailing slash)
];

const DEFAULT_MODEL = "gemini-3.8-flash"; // Free-tier default; verify exact ID in AI Studio

function parseCsvEnv(value, fallback) {
  if (!value || typeof value !== "string") return fallback;
  const items = value
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return items.length > 0 ? items : fallback;
}

function getCorsHeaders(origin, isAllowed) {
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
  if (isAllowed && origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(payload, status, origin, isAllowed) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...getCorsHeaders(origin, isAllowed),
    },
  });
}

function extractReplyText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigins = parseCsvEnv(env.ALLOWED_ORIGINS, DEFAULT_ALLOWED_ORIGINS);
    const isAllowedOrigin = Boolean(origin) && allowedOrigins.includes(origin);

    // Block any request whose Origin is missing or not in the allowlist
    if (!isAllowedOrigin) {
      return jsonResponse({ error: "Forbidden origin" }, 403, origin, false);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: getCorsHeaders(origin, true),
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405, origin, true);
    }

    const apiKey = env.AURUM_API_KEY;
    if (!apiKey) {
      return jsonResponse({ error: "Server misconfigured" }, 500, origin, true);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400, origin, true);
    }

    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) {
      return jsonResponse({ error: "Missing prompt" }, 400, origin, true);
    }

    const model =
      typeof env.GEMINI_MODEL === "string" && env.GEMINI_MODEL.trim()
        ? env.GEMINI_MODEL.trim()
        : DEFAULT_MODEL;

    const upstreamUrls = parseCsvEnv(env.UPSTREAM_URLS, DEFAULT_UPSTREAM_URLS);
    const geminiPayload = {
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
    };

    let lastStatus = 502;
    for (const baseUrl of upstreamUrls) {
      const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

      try {
        const upstreamRes = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(geminiPayload),
        });

        lastStatus = upstreamRes.status;
        if (!upstreamRes.ok) {
          // Try next hot-swappable URL on server/rate-limit errors
          if (upstreamRes.status >= 500 || upstreamRes.status === 429) {
            continue;
          }
          return jsonResponse(
            { error: "Upstream request failed", status: upstreamRes.status },
            upstreamRes.status,
            origin,
            true
          );
        }

        const data = await upstreamRes.json();
        const aiReply = extractReplyText(data);
        return jsonResponse({ AI_REPLY: aiReply }, 200, origin, true);
      } catch {
        // Network failure on this upstream: hot-swap to the next URL
        continue;
      }
    }

    return jsonResponse(
      { error: "All upstream endpoints unavailable" },
      lastStatus >= 400 ? lastStatus : 502,
      origin,
      true
    );
  },
};
