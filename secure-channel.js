// 手機 ↔ 電腦加密通道（手機網頁與側邊欄共用同一份檔案）
// 配對碼只存在手機與電腦；頻道名稱與加密金鑰都由配對碼推導，網頁原始碼裡沒有任何秘密。
(function (root) {
  "use strict";
  const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford Base32，避開易混淆的 I L O U
  const BODY_LEN = 26; // 130 bits
  const PREFIX = "E1.";
  const MAX_PLAIN_BYTES = 2900; // 加密並編碼後仍低於 ntfy 單則 4096 bytes 上限
  const AAD = new TextEncoder().encode("ai-vault-v1");
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const keyCache = new Map();

  function compact(code) {
    return String(code || "").toUpperCase().replace(/[^0-9A-Z]/g, "")
      .replace(/O/g, "0").replace(/[IL]/g, "1");
  }
  function checksum(body) {
    let h = 7;
    for (const c of body) h = (h * 33 + ALPHABET.indexOf(c) + 1) % 1021;
    return ALPHABET[h >> 5] + ALPHABET[h & 31];
  }
  // 看起來像配對碼（不論有沒有打錯）。打錯時必須擋下，不能退回公開頻道。
  function looksSecure(code) { return /^\s*S[1IL]/i.test(String(code || "")); }
  function isValid(code) {
    const c = compact(code);
    if (!c.startsWith("S1") || c.length !== 2 + BODY_LEN + 2) return false;
    const body = c.slice(2, 2 + BODY_LEN);
    return [...body].every(ch => ALPHABET.includes(ch)) && checksum(body) === c.slice(-2);
  }
  function format(code) { return compact(code).match(/.{1,5}/g).join("-"); }
  function newCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(BODY_LEN));
    const body = Array.from(bytes, b => ALPHABET[b & 31]).join("");
    return format("S1" + body + checksum(body));
  }

  async function derive(code) {
    if (!isValid(code)) throw new Error("配對碼不正確，請重新掃描或檢查是否打錯");
    const c = compact(code);
    if (!keyCache.has(c)) {
      keyCache.set(c, (async () => {
        const base = await crypto.subtle.importKey("raw", enc.encode(c), "HKDF", false, ["deriveBits", "deriveKey"]);
        const params = info => ({ name: "HKDF", hash: "SHA-256", salt: enc.encode("ai-vault"), info: enc.encode(info) });
        const topicBits = new Uint8Array(await crypto.subtle.deriveBits(params("topic"), base, 160));
        const key = await crypto.subtle.deriveKey(params("message"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
        return { topic: "aiv2_" + Array.from(topicBits, b => b.toString(16).padStart(2, "0")).join(""), key };
      })());
    }
    return keyCache.get(c);
  }

  function toB64(bytes) {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  function fromB64(s) {
    return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  }

  async function encrypt(code, obj) {
    const { key } = await derive(code);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv);
    out.set(ct, 12);
    return PREFIX + toB64(out);
  }
  async function decrypt(code, message) {
    if (!String(message).startsWith(PREFIX)) throw new Error("非加密訊息");
    const { key } = await derive(code);
    const raw = fromB64(message.slice(PREFIX.length));
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: AAD }, key, raw.slice(12));
    return JSON.parse(dec.decode(pt));
  }

  // 解析 ntfy 回傳的多行 JSON，新到舊；解不開的（外人塞的假資料）直接忽略。
  async function readNotes(code, ndjson) {
    const notes = [];
    for (const line of String(ndjson || "").split("\n").filter(Boolean).reverse()) {
      try {
        const evt = JSON.parse(line);
        if (evt.event !== "message" || !evt.message) continue;
        const obj = await decrypt(code, evt.message);
        for (const n of (Array.isArray(obj.notes) ? obj.notes : [])) {
          if (n && /^https?:\/\//i.test(n.url || "")) notes.push(n);
        }
      } catch (e) {}
    }
    return notes;
  }

  // 依「位元組」分批，確保中文標題也不會超過上限；單筆過大時先縮短文字，仍過大則回報 oversize。
  function packNotes(items) {
    const size = arr => enc.encode(JSON.stringify({ notes: arr })).length;
    const slim = (n, t, m) => ({
      id: n.id, url: n.url, title: (n.title || "").slice(0, t), platform: n.platform || "網頁",
      category: n.category || "AI 工具與新技術", note: (n.note || "").slice(0, m),
      aiStatus: n.aiStatus || "PENDING", createdAt: n.createdAt
    });
    const batches = [], oversize = [];
    let cur = [];
    for (const item of items) {
      let n = slim(item, 140, 140);
      if (size([n]) > MAX_PLAIN_BYTES) n = slim(item, 30, 60);
      if (size([n]) > MAX_PLAIN_BYTES) { oversize.push(item); continue; }
      if (cur.length && size([...cur, n]) > MAX_PLAIN_BYTES) { batches.push(cur); cur = []; }
      cur.push(n);
    }
    if (cur.length) batches.push(cur);
    return { batches, oversize };
  }

  async function send(code, items) {
    const { topic } = await derive(code);
    const { batches, oversize } = packNotes(items);
    for (let i = 0; i < batches.length; i++) {
      if (i) await new Promise(r => setTimeout(r, 350));
      const resp = await fetch(`https://ntfy.sh/${topic}`, {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: await encrypt(code, { notes: batches[i] }),
        keepalive: true
      });
      if (!resp.ok) throw new Error(`ntfy HTTP ${resp.status}`);
    }
    return { oversize };
  }

  // QR Code：固定版本 5、容錯 L、遮罩 0，最多 106 bytes，足夠放配對網址。
  function qrMatrix(text) {
    const data = enc.encode(text);
    if (data.length > 106) throw new Error("QR 內容過長");
    const N = 37, DATA = 108, EC = 26;
    let bits = "0100" + data.length.toString(2).padStart(8, "0");
    for (const b of data) bits += b.toString(2).padStart(8, "0");
    bits += "0".repeat(Math.min(4, DATA * 8 - bits.length));
    bits += "0".repeat((8 - bits.length % 8) % 8);
    const cw = bits.match(/.{8}/g).map(b => parseInt(b, 2));
    for (let p = 0xEC; cw.length < DATA; p ^= 0xEC ^ 0x11) cw.push(p);
    const mul = (x, y) => {
      let z = 0;
      for (let i = 7; i >= 0; i--) { z = (z << 1) ^ ((z >>> 7) * 0x11D); z ^= ((y >>> i) & 1) * x; }
      return z;
    };
    const div = new Array(EC).fill(0);
    div[EC - 1] = 1;
    for (let i = 0, r = 1; i < EC; i++, r = mul(r, 2)) {
      for (let j = 0; j < EC; j++) div[j] = mul(div[j], r) ^ (j + 1 < EC ? div[j + 1] : 0);
    }
    const rem = new Array(EC).fill(0);
    for (const b of cw) {
      const f = b ^ rem.shift();
      rem.push(0);
      div.forEach((c, i) => { rem[i] ^= mul(c, f); });
    }
    const all = cw.concat(rem);
    const m = Array.from({ length: N }, () => new Array(N).fill(false));
    const fixed = Array.from({ length: N }, () => new Array(N).fill(false));
    const set = (x, y, v) => { if (x >= 0 && y >= 0 && x < N && y < N) { m[y][x] = !!v; fixed[y][x] = true; } };
    for (let i = 0; i < N; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
    for (const [cx, cy] of [[3, 3], [N - 4, 3], [3, N - 4]]) {
      for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(cx + dx, cy + dy, d !== 2 && d !== 4);
      }
    }
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(30 + dx, 30 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    const fmt = 0b111011111000100, fb = i => (fmt >>> i) & 1;
    for (let i = 0; i <= 5; i++) set(8, i, fb(i));
    set(8, 7, fb(6)); set(8, 8, fb(7)); set(7, 8, fb(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, fb(i));
    for (let i = 0; i < 8; i++) set(N - 1 - i, 8, fb(i));
    for (let i = 8; i < 15; i++) set(8, N - 15 + i, fb(i));
    set(8, N - 8, 1);
    let k = 0;
    for (let right = N - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let v = 0; v < N; v++) for (let j = 0; j < 2; j++) {
        const x = right - j, y = ((right + 1) & 2) === 0 ? N - 1 - v : v;
        if (fixed[y][x]) continue;
        const bit = k < all.length * 8 ? (all[k >>> 3] >>> (7 - (k & 7))) & 1 : 0;
        k++;
        m[y][x] = !!(bit ^ ((x + y) % 2 === 0 ? 1 : 0));
      }
    }
    return m;
  }
  function drawQr(canvas, text, scale = 5) {
    const m = qrMatrix(text), quiet = 4, px = (m.length + quiet * 2) * scale;
    canvas.width = canvas.height = px;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, px, px);
    ctx.fillStyle = "#000";
    m.forEach((row, y) => row.forEach((on, x) => { if (on) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale); }));
  }

  root.SecureChannel = { looksSecure, isValid, format, newCode, derive, encrypt, decrypt, readNotes, packNotes, send, drawQr };
})(typeof self !== "undefined" ? self : globalThis);
