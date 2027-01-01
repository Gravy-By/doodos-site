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


async function getPublicProducts(env) {
  const response = await githubRequest(
    "/repos/" + OWNER + "/" + REPO + "/contents/" + PRODUCTS_PATH + "?ref=" + BRANCH,
    env.GITHUB_TOKEN
  );
  if (!response.ok) throw new Error("Не удалось загрузить каталог");
  const file = await response.json();
  const binary = atob(file.content.replace(/\n/g, ""));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const products = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(products)) throw new Error("Некорректный каталог");
  return products;
}

function yookassaAuth(env) {
  if (!env.YOOKASSA_SHOP_ID || !env.YOOKASSA_SECRET_KEY) return null;
  return "Basic " + btoa(env.YOOKASSA_SHOP_ID + ":" + env.YOOKASSA_SECRET_KEY);
}

async function yookassaRequest(path, env, options = {}) {
  const authorization = yookassaAuth(env);
  if (!authorization) throw new Error("Платёжный сервис ещё не настроен");
  return fetch("https://api.yookassa.ru/v3" + path, {
    ...options,
    headers: {
      "Authorization": authorization,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
}

async function checkMinecraftEligibility(env, playerName, condition) {
  if (!condition || condition === "none") return { ok: true };
  if (!env.PAYMENT_EVENTS || !env.MINECRAFT_BRIDGE_SECRET) {
    return { ok: false, unavailable: true, reason: "Проверка игрового сервера сейчас недоступна." };
  }
  const id = crypto.randomUUID();
  const key = "minecraft-check-" + id;
  await env.PAYMENT_EVENTS.put(key, JSON.stringify({
    id, playerName, condition, status: "pending", createdAt: new Date().toISOString()
  }), { expirationTtl: 90 });
  await addQueueId(env, "minecraft-check-index", id);

  for (let attempt = 0; attempt < 24; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const raw = await env.PAYMENT_EVENTS.get(key);
    if (!raw) return { ok: false, unavailable: true, reason: "Сервер не ответил на проверку." };
    let check;
    try { check = JSON.parse(raw); } catch {
      return { ok: false, unavailable: true, reason: "Ошибка ответа игрового сервера." };
    }
    if (check.status === "completed") {
      await env.PAYMENT_EVENTS.delete(key);
      return { ok: true };
    }
    if (check.status === "rejected") {
      await env.PAYMENT_EVENTS.delete(key);
      return { ok: false, reason: String(check.reason || "Условие покупки не выполнено.") };
    }
  }

  await env.PAYMENT_EVENTS.delete(key);
  return { ok: false, unavailable: true, reason: "Игровой сервер не ответил вовремя. Попробуй позже." };
}

async function addQueueId(env, indexKey, id) {
  const raw = await env.PAYMENT_EVENTS.get(indexKey);
  let ids = [];
  if (raw) {
    try { ids = JSON.parse(raw); } catch { ids = []; }
  }
  if (!Array.isArray(ids)) ids = [];
  if (!ids.includes(id)) {
    ids.push(id);
    await env.PAYMENT_EVENTS.put(indexKey, JSON.stringify(ids));
  }
}

async function removeQueueId(env, indexKey, id) {
  const raw = await env.PAYMENT_EVENTS.get(indexKey);
  if (!raw) return;
  let ids;
  try { ids = JSON.parse(raw); } catch { return; }
  if (!Array.isArray(ids)) return;
  const next = ids.filter((value) => value !== id);
  if (next.length) await env.PAYMENT_EVENTS.put(indexKey, JSON.stringify(next));
  else await env.PAYMENT_EVENTS.delete(indexKey);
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
    const commands = item.commands === undefined ? [] : item.commands;
    if (!Array.isArray(commands) || commands.length > 10 || commands.some((command) => typeof command !== "string" || !command.trim() || command.trim().length > 200 || command.includes("\n") || command.includes("\r"))) return null;
    const condition = item.condition === undefined ? "none" : String(item.condition);
    if (!["none", "lifestealz_eliminated", "gravybam_banned"].includes(condition)) return null;
    result.push({ id, name, description, price: Math.round(price), icon: icon || "🛍️", commands: commands.map((command) => command.trim()), condition });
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


    if (url.pathname === "/api/minecraft/next" && request.method === "GET") {
      const auth = request.headers.get("Authorization") || "";
      if (!env.MINECRAFT_BRIDGE_SECRET || auth !== "Bearer " + env.MINECRAFT_BRIDGE_SECRET) {
        return reply({ error: "Unauthorized" }, 401, origin);
      }
      if (!env.PAYMENT_EVENTS) return reply({ error: "Queue storage is unavailable" }, 503, origin);
      const checkIndexRaw = await env.PAYMENT_EVENTS.get("minecraft-check-index");
      let checkIds = [];
      try { checkIds = checkIndexRaw ? JSON.parse(checkIndexRaw) : []; } catch { checkIds = []; }
      if (!Array.isArray(checkIds)) checkIds = [];
      for (const id of checkIds) {
        const raw = await env.PAYMENT_EVENTS.get("minecraft-check-" + id);
        if (!raw) {
          await removeQueueId(env, "minecraft-check-index", id);
          continue;
        }
        let check;
        try { check = JSON.parse(raw); } catch { continue; }
        if (check.status === "pending") {
          return reply({ check: { id: check.id, playerName: check.playerName, condition: check.condition } }, 200, origin);
        }
      }
      const jobIndexRaw = await env.PAYMENT_EVENTS.get("minecraft-job-index");
      let jobIds = [];
      try { jobIds = jobIndexRaw ? JSON.parse(jobIndexRaw) : []; } catch { jobIds = []; }
      if (!Array.isArray(jobIds)) jobIds = [];
      for (const id of jobIds) {
        const raw = await env.PAYMENT_EVENTS.get("minecraft-job-" + id);
        if (!raw) {
          await removeQueueId(env, "minecraft-job-index", id);
          continue;
        }
        let job;
        try { job = JSON.parse(raw); } catch { continue; }
        if (job.status === "pending") {
          return reply({ job: { id: job.id, playerName: job.playerName, commands: job.commands, condition: job.condition || "none" } }, 200, origin);
        }
        if (job.status === "completed" || job.status === "rejected") {
          await removeQueueId(env, "minecraft-job-index", id);
        }
      }
      return reply({ job: null }, 200, origin);
    }

    if (url.pathname === "/api/minecraft/check-result" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      if (!env.MINECRAFT_BRIDGE_SECRET || auth !== "Bearer " + env.MINECRAFT_BRIDGE_SECRET) {
        return reply({ error: "Unauthorized" }, 401, origin);
      }
      if (!env.PAYMENT_EVENTS) return reply({ error: "Queue storage is unavailable" }, 503, origin);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "Invalid JSON" }, 400, origin); }
      const id = String(body.id || "");
      if (!/^[a-f0-9-]{36}$/i.test(id) || typeof body.eligible !== "boolean") {
        return reply({ error: "Invalid check result" }, 400, origin);
      }
      const key = "minecraft-check-" + id;
      const raw = await env.PAYMENT_EVENTS.get(key);
      if (!raw) return reply({ error: "Check request expired" }, 404, origin);
      let check;
      try { check = JSON.parse(raw); } catch { return reply({ error: "Invalid check record" }, 500, origin); }
      check.status = body.eligible ? "completed" : "rejected";
      if (!body.eligible) check.reason = String(body.reason || "Условие покупки не выполнено.").slice(0, 300);
      check.respondedAt = new Date().toISOString();
      await env.PAYMENT_EVENTS.put(key, JSON.stringify(check), { expirationTtl: 90 });
      await removeQueueId(env, "minecraft-check-index", id);
      return reply({ ok: true }, 200, origin);
    }

    if (url.pathname === "/api/minecraft/ack" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      if (!env.MINECRAFT_BRIDGE_SECRET || auth !== "Bearer " + env.MINECRAFT_BRIDGE_SECRET) {
        return reply({ error: "Unauthorized" }, 401, origin);
      }
      if (!env.PAYMENT_EVENTS) return reply({ error: "Queue storage is unavailable" }, 503, origin);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "Invalid JSON" }, 400, origin); }
      const id = String(body.id || "");
      if (!/^[a-f0-9-]{36}$/i.test(id)) return reply({ error: "Invalid job ID" }, 400, origin);
      const key = "minecraft-job-" + id;
      const raw = await env.PAYMENT_EVENTS.get(key);
      if (!raw) return reply({ error: "Job not found" }, 404, origin);
      let job;
      try { job = JSON.parse(raw); } catch { return reply({ error: "Invalid job record" }, 500, origin); }
      const requestedStatus = body.status === "rejected" ? "rejected" : "completed";
      if (job.status !== "completed" && job.status !== "rejected") {
        job.status = requestedStatus;
        job.completedAt = new Date().toISOString();
        if (requestedStatus === "rejected") job.failureReason = String(body.reason || "Eligibility check failed").slice(0, 300);
        await env.PAYMENT_EVENTS.put(key, JSON.stringify(job), { expirationTtl: 60 * 60 * 24 * 365 });
      }
      await removeQueueId(env, "minecraft-job-index", id);
      return reply({ ok: true, status: job.status }, 200, origin);
    }

    if (url.pathname === "/api/yookassa/webhook" && request.method === "POST") {
      if (!env.DISCORD_WEBHOOK_URL || !env.PAYMENT_EVENTS) {
        return reply({ error: "Уведомления не настроены" }, 503, origin);
      }

      let notification;
      try { notification = await request.json(); } catch {
        return reply({ error: "Некорректное уведомление" }, 400, origin);
      }

      if (notification.event !== "payment.succeeded") {
        return reply({ ok: true, ignored: true }, 200, origin);
      }

      const paymentId = String(notification.object?.id || "");
      if (!paymentId || paymentId.length > 100) {
        return reply({ error: "Не указан ID платежа" }, 400, origin);
      }

      const eventKey = "yookassa-payment-" + paymentId;
      if (await env.PAYMENT_EVENTS.get(eventKey)) {
        return reply({ ok: true, duplicate: true }, 200, origin);
      }

      let paymentResponse;
      try {
        paymentResponse = await yookassaRequest("/payments/" + encodeURIComponent(paymentId), env);
      } catch {
        return reply({ error: "Не удалось проверить платёж в ЮKassa" }, 502, origin);
      }
      if (!paymentResponse.ok) {
        return reply({ error: "ЮKassa не подтвердила платёж" }, 502, origin);
      }

      const payment = await paymentResponse.json().catch(() => ({}));
      if (payment.status !== "succeeded" || payment.paid !== true) {
        return reply({ ok: true, ignored: true }, 200, origin);
      }

      const metadata = payment.metadata || {};
      const playerName = String(metadata.player_name || "").slice(0, 16);
      const productId = String(metadata.product_id || "");
      const productName = String(metadata.product_name || "Товар").slice(0, 100);
      if (!/^[A-Za-z0-9_]{3,16}$/.test(playerName) || !productId) {
        return reply({ error: "В платеже отсутствуют данные заказа" }, 400, origin);
      }

      let products = [];
      try { products = await getPublicProducts(env); } catch {
        return reply({ error: "Не удалось загрузить изображение товара" }, 502, origin);
      }
      const product = products.find((item) => item && item.id === productId);
      if (!product || !Number.isSafeInteger(Number(product.price)) || Number(payment.amount?.value) !== Number(product.price)) {
        return reply({ error: "Сумма или товар платежа не совпадает с каталогом" }, 400, origin);
      }
      const orderId = String(metadata.order_id || paymentId);
      if (!/^[a-f0-9-]{36}$/i.test(orderId)) return reply({ error: "Некорректный ID заказа" }, 400, origin);
      const commands = Array.isArray(product.commands) ? product.commands : [];
      if (commands.length) {
        const jobKey = "minecraft-job-" + orderId;
        if (!await env.PAYMENT_EVENTS.get(jobKey)) {
          await env.PAYMENT_EVENTS.put(jobKey, JSON.stringify({ id: orderId, paymentId, playerName, productId, productName: String(product.name || "Товар").slice(0, 100), commands, condition: product.condition || "none", status: "pending", createdAt: new Date().toISOString() }), { expirationTtl: 60 * 60 * 24 * 365 });
          await addQueueId(env, "minecraft-job-index", orderId);
        }
      }
      const amount = String(payment.amount?.value || "");
      const currency = String(payment.amount?.currency || "RUB");
      const icon = String(product?.icon || "");
      let imageUrl = "";
      if (icon.startsWith("/") && !icon.startsWith("//")) {
        imageUrl = "https://web.doodos.online" + icon;
      } else if (/^https:\/\//i.test(icon)) {
        try {
          const parsedIcon = new URL(icon);
          if (parsedIcon.protocol === "https:") imageUrl = parsedIcon.href;
        } catch {}
      }

      const embed = {
        color: 4257060,
        author: {
          name: productName,
          ...(imageUrl ? { icon_url: imageUrl } : {})
        },
        description: "Никнейм: " + playerName,
        fields: [
          { name: "Сумма", value: amount + " " + currency, inline: true },
          { name: "Заказ", value: orderId.slice(0, 100), inline: true }
        ],
        ...(imageUrl ? { image: { url: imageUrl } } : {})
      };

      let discordResponse;
      try {
        discordResponse = await fetch(env.DISCORD_WEBHOOK_URL + (env.DISCORD_WEBHOOK_URL.includes("?") ? "&" : "?") + "wait=true", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content: "<@&1556177067882717204> Новая покупка",
            embeds: [embed],
            allowed_mentions: { roles: ["1556177067882717204"] }
          })
        });
      } catch {
        return reply({ error: "Не удалось отправить уведомление в Discord" }, 502, origin);
      }
      if (!discordResponse.ok) {
        return reply({ error: "Discord отклонил уведомление" }, 502, origin);
      }

      await env.PAYMENT_EVENTS.put(eventKey, "sent", { expirationTtl: 60 * 60 * 24 * 365 });
      return reply({ ok: true }, 200, origin);
    }

    if (url.pathname === "/api/payment/create" && request.method === "POST") {
      if (origin !== ALLOWED_ORIGIN) return reply({ error: "Origin запрещён" }, 403, origin);
      let body;
      try { body = await request.json(); } catch { return reply({ error: "Некорректный JSON" }, 400, origin); }

      const productId = String(body.productId || "");
      const playerName = String(body.playerName || "").trim();
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(productId)) {
        return reply({ error: "Не удалось определить товар" }, 400, origin);
      }
      if (!/^[A-Za-z0-9_]{3,16}$/.test(playerName)) {
        return reply({ error: "Ник Minecraft должен содержать 3–16 символов: только латинские буквы, цифры и _" }, 400, origin);
      }

      let products;
      try { products = await getPublicProducts(env); } catch {
        return reply({ error: "Не удалось загрузить каталог товаров" }, 502, origin);
      }
      const product = products.find((item) => item && item.id === productId);
      const price = Number(product?.price);
      if (!product || !Number.isSafeInteger(price) || price <= 0) {
        return reply({ error: "Этот товар сейчас нельзя оплатить" }, 400, origin);
      }

      const eligibility = await checkMinecraftEligibility(env, playerName, product.condition || "none");
      if (!eligibility.ok) {
        return reply({ error: eligibility.reason || "Условие покупки не выполнено." }, eligibility.unavailable ? 503 : 409, origin);
      }

      const orderId = crypto.randomUUID();
      let paymentResponse;
      try {
        paymentResponse = await yookassaRequest("/payments", env, {
          method: "POST",
          headers: { "Idempotence-Key": crypto.randomUUID() },
          body: JSON.stringify({
            amount: { value: price.toFixed(2), currency: "RUB" },
            capture: true,
            confirmation: {
              type: "redirect",
              return_url: "https://web.doodos.online/payment/return/?order_id=" + encodeURIComponent(orderId)
            },
            description: ("DooDos " + orderId + " " + String(product.name)).slice(0, 128),
            metadata: {
              order_id: orderId,
              product_id: productId,
              product_name: String(product.name).slice(0, 100),
              player_name: playerName
            }
          })
        });
      } catch {
        return reply({ error: "Не удалось связаться с ЮKassa" }, 502, origin);
      }

      const payment = await paymentResponse.json().catch(() => ({}));
      if (!paymentResponse.ok || !payment.confirmation?.confirmation_url) {
        return reply({ error: "ЮKassa не смогла создать платёж. Проверь настройки магазина." }, 502, origin);
      }
      return reply({
        ok: true,
        orderId,
        confirmationUrl: payment.confirmation.confirmation_url
      }, 200, origin);
    }

    if (!["GET", "PUT"].includes(request.method) || url.pathname !== "/api/products") {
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
