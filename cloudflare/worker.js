const OWNER = "Gravy-By";
const REPO = "doodos-site";
const BRANCH = "main";
const PRODUCTS_PATH = "products.json";
const ALLOWED_ORIGIN = "https://web.doodos.online";
const SESSION_TTL = 8 * 60 * 60;

const encoder = new TextEncoder();

function cors(origin) {
  if (origin !== ALLOWED_ORIGIN) return {};
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}

function reply(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...cors(origin),
    },
  });
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value) {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

async function createSession(secret) {
  const payload = toBase64Url(encoder.encode(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_TTL })));
  return payload + "." + toBase64Url(await sign(payload, secret));
}

async function validSession(request, secret) {
  const header = request.headers.get("Authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]
    );
    const ok = await crypto.subtle.verify("HMAC", key, fromBase64Url(signature), encoder.encode(payload));
    if (!ok) return false;
    const data = JSON.parse(new TextDecoder().decode(fromBase64Url(payload)));
    return Number.isFinite(data.exp) && data.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function githubRequest(path, token, options = {}) {
  return fetch("https://api.github.com" + path, {
    ...options,
    headers: {
      "Accept": "application/vnd.github+json",
      "Authorization": "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "DooDos-Admin",
      ...(options.headers || {}),
    },
  });
}

function encodeContent(value) {
  const bytes = encoder.encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function validateProducts(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const ids = new Set();
  const result = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return null;
    const id = String(item.id || "");
    const name = String(item.name || "").trim();
    const description = String(item.description || "").trim();
    const icon = String(item.icon || "").trim();
    const price = Number(item.price);
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id) || ids.has(id)) return null;
    if (!name || name.length > 80 || description.length > 500 || icon.length > 500) return null;
    if (!Number.isFinite(price) || price < 0 || price > 10000000) return null;
    ids.add(id);
    result.push({ id, name, description, price: Math.round(price), icon: icon || "🛍️" });
  }
  return result;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (origin !== ALLOWED_ORIGIN) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: cors(origin) });
    }

    if (origin && origin !== ALLOWED_ORIGIN) return reply({ error: "Origin запрещён" }, 403, origin);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return reply({ ok: true }, 200, origin);
    }

    if (url.pathname === "/api/login" && request.method === "POST") {
      if (origin !== ALLOWED_ORIGIN) return reply({ error: "Origin запрещён" }, 403, origin);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "Некорректный JSON" }, 400, origin); }
      if (typeof body.password !== "string" || body.password.length > 200) {
        return reply({ error: "Неверный пароль" }, 401, origin);
      }
      const [provided, expected] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(body.password)),
        crypto.subtle.digest("SHA-256", encoder.encode(env.ADMIN_PASSWORD || "")),
      ]);
      const a = new Uint8Array(provided);
      const b = new Uint8Array(expected);
      let diff = a.length ^ b.length;
      for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
      if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET || diff !== 0) {
        return reply({ error: "Неверный пароль" }, 401, origin);
      }
      return reply({ token: await createSession(env.SESSION_SECRET) }, 200, origin);
    }

    if (url.pathname === "/api/upload" && request.method === "POST") {
      if (!await validSession(request, env.SESSION_SECRET || "")) {
        return reply({ error: "Сессия истекла. Войди заново." }, 401, origin);
      }
      let body;
      try { body = await request.json(); } catch { return reply({ error: "Некорректный JSON" }, 400, origin); }
      const mime = String(body.mimeType || "");
      const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
      if (!extensions[mime] || typeof body.data !== "string" || body.data.length > 2800000) {
        return reply({ error: "Неверный формат или размер файла. Максимум 2 МБ." }, 400, origin);
      }
      const cleanName = String(body.fileName || "icon").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80);
      const fileName = Date.now() + "-" + cleanName.replace(/\.[^.]*$/, "") + "." + extensions[mime];
      const path = "assets/products/" + fileName;
      const uploadResponse = await githubRequest("/repos/" + OWNER + "/" + REPO + "/contents/" + path, env.GITHUB_TOKEN, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Upload product icon",
          content: body.data,
          branch: BRANCH,
        }),
      });
      if (!uploadResponse.ok) return reply({ error: "GitHub не смог загрузить изображение", details: await uploadResponse.text() }, 502, origin);
      return reply({ ok: true, path: "/" + path }, 200, origin);
    }

    if (!["GET", "PUT"].includes(request.method) || url.pathname !== "/api/products") {
      return reply({ error: "Маршрут не найден" }, 404, origin);
    }    if (!["GET", "PUT"].includes(request.method) || url.pathname !== "/api/products") {
      return reply({ error: "Маршрут не найден" }, 404, origin);
    }

    if (!await validSession(request, env.SESSION_SECRET || "")) {
      return reply({ error: "Сессия истекла. Войди заново." }, 401, origin);
    }

    const apiPath = "/repos/" + OWNER + "/" + REPO + "/contents/" + PRODUCTS_PATH;
    if (request.method === "GET") {
      const response = await githubRequest(apiPath + "?ref=" + BRANCH, env.GITHUB_TOKEN);
      if (!response.ok) return reply({ error: "GitHub не смог прочитать каталог", details: await response.text() }, 502, origin);
      const file = await response.json();
      const binary = atob(file.content.replace(/\n/g, ""));
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      let products;
      try { products = JSON.parse(new TextDecoder().decode(bytes)); } catch {
        return reply({ error: "products.json содержит некорректный JSON" }, 500, origin);
      }
      return reply({ products }, 200, origin);
    }

    let body;
    try { body = await request.json(); } catch { return reply({ error: "Некорректный JSON" }, 400, origin); }
    const products = validateProducts(body.products);
    if (!products) return reply({ error: "Проверь товары: максимум 100, уникальные ID, название и корректная цена." }, 400, origin);

    const currentResponse = await githubRequest(apiPath + "?ref=" + BRANCH, env.GITHUB_TOKEN);
    if (!currentResponse.ok) return reply({ error: "Не удалось получить текущую версию каталога GitHub" }, 502, origin);
    const current = await currentResponse.json();
    const updateResponse = await githubRequest(apiPath, env.GITHUB_TOKEN, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Update DooDos shop catalog",
        content: encodeContent(JSON.stringify(products, null, 2) + "\n"),
        sha: current.sha,
        branch: BRANCH,
      }),
    });
    if (!updateResponse.ok) return reply({ error: "GitHub не смог сохранить каталог", details: await updateResponse.text() }, 502, origin);
    return reply({ ok: true, products }, 200, origin);
  },
};
