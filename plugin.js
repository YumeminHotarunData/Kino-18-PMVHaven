/// <reference path="./kino.d.ts" />

/**
 * PMVHaven for Kino v1.0.3
 * PMV / HMV community — https://pmvhaven.com/
 * API JSON directa (MP4 en S3). Solo +18.
 *
 * v1.0.3: export resolve devuelve stream directo (no {streams}); MP4 primario en auto.
 */

const HOST = "https://pmvhaven.com";
const API = HOST + "/api";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const MAX_FILA = 48;
const MAX_BUSQUEDA = 80;
const MAX_VER_MAS = 80;
const PAGE_SIZE = 24;

// ---------------- util ----------------

function log(...args) {
  try {
    kino.log(...args);
  } catch (_) {}
}

function cfg(key, fallback) {
  try {
    const v = kino.config.get(key);
    return v != null && v !== "" ? v : fallback;
  } catch (_) {
    return fallback;
  }
}

function esKinoError(e) {
  return !!e && typeof e.name === "string" && e.name.indexOf("KinoError_") === 0;
}

function quitarEspacios(t) {
  return String(t == null ? "" : t).replace(/\s+/g, " ").trim();
}

function recortar(t, n) {
  t = quitarEspacios(t);
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function headers(extra) {
  const h = {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9,es;q=0.8",
    Referer: HOST + "/",
    Origin: HOST,
  };
  if (extra) for (const k in extra) h[k] = extra[k];
  return h;
}

// ---------------- red / API ----------------

async function apiGet(path, opts) {
  opts = opts || {};
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 14000;
  const url = path.indexOf("http") === 0 ? path : API + path;
  const r = await kino.fetch(url, {
    headers: headers(opts.headers),
    timeoutMs: timeoutMs,
  });
  if (r.status === 429) {
    throw kino.error("rate_limited", "pmvhaven limitando peticiones");
  }
  if (!r.ok) {
    throw kino.error(
      r.status === 404 ? "not_found" : "unavailable",
      "HTTP " + r.status + " " + url
    );
  }
  let text = "";
  try {
    text = r.text();
  } catch (_) {
    text = "";
  }
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    log("api json fail", url, String(e));
    return null;
  }
}

async function apiGetSuave(path, opts) {
  try {
    return await apiGet(path, opts);
  } catch (e) {
    if (esKinoError(e) && e.name.indexOf("KinoError_rate_limited") === 0) throw e;
    return null;
  }
}

// ---------------- caché streams ----------------

function streamCacheEnabled() {
  const v = cfg("streamCache", true);
  return v !== false && v !== "false" && v !== 0 && v !== "0";
}

function streamCacheTtlSec() {
  const m = parseInt(String(cfg("streamCacheTtl", "30")), 10);
  if (!m || m < 1) return 30 * 60;
  return m * 60;
}

function streamCacheKey(id) {
  return "pmv:stream:" + id;
}

function preferQuality() {
  return String(cfg("preferQuality", "auto") || "auto").toLowerCase();
}

function streamHeaders() {
  // Cabeceras mínimas: Origin en S3 a veces provoca invalid_output / CORS
  return {
    "User-Agent": UA,
    Referer: HOST + "/",
    Accept: "*/*",
  };
}

function readStreamCache(key) {
  try {
    if (!kino.storage || !kino.storage.get) return null;
    const raw = kino.storage.get(key);
    if (!raw) return null;
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!o || !o.exp) return null;
    if (Date.now() > o.exp) {
      try {
        kino.storage.remove(key);
      } catch (_) {}
      return null;
    }
    if (o.stream && o.stream.url) return o.stream;
    if (o.streams && o.streams[0] && o.streams[0].url) return o.streams[0];
    if (o.url) return o;
    return null;
  } catch (_) {
    return null;
  }
}

function writeStreamCache(key, stream, ttlSec) {
  try {
    if (!kino.storage || !kino.storage.set) return;
    const o = {
      stream: stream,
      exp: Date.now() + (ttlSec || streamCacheTtlSec()) * 1000,
    };
    kino.storage.set(key, JSON.stringify(o));
  } catch (_) {}
}

function heightFromLabel(label) {
  const m = String(label || "").match(/(\d{3,4})\s*p/i);
  return m ? parseInt(m[1], 10) : 0;
}

function sortStreamsByQuality(list) {
  return list.slice().sort(function (a, b) {
    const ha = a.height || heightFromLabel(a.label) || 0;
    const hb = b.height || heightFromLabel(b.label) || 0;
    return hb - ha;
  });
}

function pickPreferred(streams, pref) {
  if (!streams || !streams.length) return streams;
  const sorted = sortStreamsByQuality(streams);
  pref = String(pref || "auto").toLowerCase();
  if (pref === "auto") {
    // MP4 primero (más compatible); HLS como alternativas
    const mp4 = sorted.filter(function (s) {
      return /mp4/i.test(String(s.mime || "")) || /\.mp4(\?|$)/i.test(s.url);
    });
    if (mp4.length)
      return mp4.concat(
        sorted.filter(function (s) {
          return mp4.indexOf(s) < 0;
        })
      );
    return sorted;
  }
  if (pref === "hls") {
    const hls = sorted.filter(function (s) {
      return (
        /mpegurl|m3u8/i.test(String(s.mime || "")) ||
        /\.m3u8(\?|$)/i.test(s.url)
      );
    });
    if (hls.length)
      return hls.concat(
        sorted.filter(function (s) {
          return hls.indexOf(s) < 0;
        })
      );
    return sorted;
  }
  if (pref === "mp4") {
    const mp4 = sorted.filter(function (s) {
      return /mp4/i.test(String(s.mime || "")) || /\.mp4(\?|$)/i.test(s.url);
    });
    if (mp4.length)
      return mp4.concat(
        sorted.filter(function (s) {
          return mp4.indexOf(s) < 0;
        })
      );
    return sorted;
  }
  const want = parseInt(pref, 10) || 0;
  if (want > 0) {
    const exact = sorted.filter(function (s) {
      const h = s.height || heightFromLabel(s.label);
      return h === want;
    });
    if (exact.length)
      return exact.concat(
        sorted.filter(function (s) {
          return exact.indexOf(s) < 0;
        })
      );
    return sorted.slice().sort(function (a, b) {
      const ha = a.height || heightFromLabel(a.label) || 0;
      const hb = b.height || heightFromLabel(b.label) || 0;
      return Math.abs(ha - want) - Math.abs(hb - want);
    });
  }
  return sorted;
}

function buildStreamsFromVideo(v) {
  const out = [];
  const seen = {};
  const h = streamHeaders();

  function add(url, label, mime, height) {
    url = String(url || "").trim();
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (seen[url]) return;
    seen[url] = true;
    const isHls =
      /\.m3u8(\?|$)/i.test(url) || /mpegurl/i.test(String(mime || ""));
    out.push({
      url: url,
      label: label || (isHls ? "HLS" : "MP4"),
      mime: mime || (isHls ? "application/x-mpegURL" : "video/mp4"),
      headers: h,
      height: height || heightFromLabel(label) || undefined,
    });
  }

  // Variantes HLS absolutas (evita master con rutas relativas → invalid_output)
  const variants = Array.isArray(v.hlsVariants) ? v.hlsVariants : [];
  for (let i = 0; i < variants.length; i++) {
    const hv = variants[i] || {};
    const res = String(hv.resolution || "").trim() || "";
    const hgt = hv.height || heightFromLabel(res) || 0;
    const pl = hv.playlistUrl || "";
    if (pl)
      add(
        pl,
        res || (hgt ? hgt + "p" : "HLS"),
        "application/x-mpegURL",
        hgt
      );
  }

  if (!variants.length && v.hlsMasterPlaylistUrl && v.hlsStatus === "completed") {
    add(v.hlsMasterPlaylistUrl, "HLS auto", "application/x-mpegURL", 0);
  }

  if (v.videoUrl) {
    const hh = v.height || 0;
    const lab =
      hh >= 1080
        ? "Original MP4 · 1080p"
        : hh >= 720
          ? "Original MP4 · 720p"
          : hh
            ? "Original MP4 · " + hh + "p"
            : "Original MP4";
    add(v.videoUrl, lab, v.contentType || "video/mp4", hh || undefined);
  }

  return out;
}

// ---------------- mapeo items ----------------

function itemDeVideo(v) {
  if (!v || !v._id) return null;
  const id = String(v._id);
  const title = quitarEspacios(v.title) || id;
  const poster =
    (v.thumbnailUrl && String(v.thumbnailUrl)) ||
    (v.thumbnailSizes && v.thumbnailSizes.lg && v.thumbnailSizes.lg.url) ||
    (v.thumbnailSizes && v.thumbnailSizes.md && v.thumbnailSizes.md.url) ||
    "";
  const uploader = quitarEspacios(v.uploaderUsername || v.uploader || "");
  const dur = v.durationSeconds
    ? Math.round(Number(v.durationSeconds))
    : undefined;
  return {
    id: id,
    ref: id,
    title: title,
    kind: "movie",
    poster: poster || undefined,
    adult: true,
    duration: dur,
    subtitle: uploader || undefined,
  };
}

function itemsDeLista(data) {
  const arr = (data && (data.videos || data.data)) || [];
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = {};
  for (let i = 0; i < arr.length; i++) {
    const it = itemDeVideo(arr[i]);
    if (!it || seen[it.id]) continue;
    seen[it.id] = true;
    out.push(it);
  }
  return out;
}

function slugFromRef(ref) {
  let r = String(ref || "").trim();
  if (!r) return "";
  const m = r.match(/\/video\/([^\/?#]+)/i);
  if (m) r = m[1];
  const m2 = r.match(/_([a-f0-9]{20,})$/i);
  if (m2) return m2[1];
  if (/^[a-f0-9]{20,}$/i.test(r)) return r;
  return r;
}

// ---------------- capabilities ----------------

export async function search(query, cursor) {
  const q = quitarEspacios(query);
  if (!q) return { items: [] };
  const page = cursor ? parseInt(String(cursor), 10) || 1 : 1;
  const data = await apiGet(
    "/videos/search?q=" +
      encodeURIComponent(q) +
      "&limit=" +
      MAX_BUSQUEDA +
      "&page=" +
      page,
    { timeoutMs: 16000 }
  );
  const items = itemsDeLista(data).slice(0, MAX_BUSQUEDA);
  const pag = data && data.pagination;
  const hasNext =
    pag &&
    (pag.hasNext === true || (pag.page || page) < (pag.totalPages || 0));
  return {
    items: items,
    nextCursor: hasNext ? String(page + 1) : undefined,
  };
}

export async function home() {
  const limit = MAX_FILA;
  const [newest, trending, popular, hmv] = await Promise.all([
    apiGetSuave("/videos?limit=" + limit + "&sort=newest&page=1"),
    apiGetSuave("/videos/trending?limit=" + limit),
    apiGetSuave("/videos?limit=" + limit + "&sort=views&page=1"),
    apiGetSuave("/videos?limit=" + limit + "&tag=hmv&page=1"),
  ]);

  const rows = [];
  function push(id, title, titleEn, data, ref) {
    const items = itemsDeLista(data).slice(0, limit);
    if (!items.length) return;
    rows.push({
      id: id,
      title: title,
      titleEn: titleEn || title,
      items: items,
      ref: ref,
    });
  }

  push("newest", "Nuevos", "Newest", newest, "newest");
  push("trending", "Tendencias", "Trending", trending, "trending");
  push("popular", "Más vistos", "Most viewed", popular, "popular");
  push("hmv", "HMV", "HMV", hmv, "tag:hmv");

  return { rows: rows };
}

export async function browse(ref, cursor) {
  let path = String(ref || "").trim();
  const page = cursor ? parseInt(String(cursor), 10) || 1 : 1;
  let apiPath = "";

  if (!path || path === "home" || path === "newest" || path === "/") {
    apiPath = "/videos?limit=" + PAGE_SIZE + "&sort=newest&page=" + page;
  } else if (path === "trending") {
    apiPath = "/videos/trending?limit=" + PAGE_SIZE;
  } else if (path === "popular" || path === "views") {
    apiPath = "/videos?limit=" + PAGE_SIZE + "&sort=views&page=" + page;
  } else if (path === "rating") {
    apiPath = "/videos?limit=" + PAGE_SIZE + "&sort=rating&page=" + page;
  } else if (path.indexOf("tag:") === 0) {
    const tag = path.slice(4);
    apiPath =
      "/videos?limit=" +
      PAGE_SIZE +
      "&tag=" +
      encodeURIComponent(tag) +
      "&page=" +
      page;
  } else if (path.indexOf("search:") === 0) {
    const q = path.slice(7);
    apiPath =
      "/videos/search?q=" +
      encodeURIComponent(q) +
      "&limit=" +
      PAGE_SIZE +
      "&page=" +
      page;
  } else {
    apiPath =
      "/videos?limit=" +
      PAGE_SIZE +
      "&tag=" +
      encodeURIComponent(path) +
      "&page=" +
      page;
  }

  const data = await apiGet(apiPath, { timeoutMs: 16000 });
  const items = itemsDeLista(data).slice(0, MAX_VER_MAS);
  const pag = data && data.pagination;
  let nextCursor;
  if (path === "trending") {
    nextCursor = undefined;
  } else if (
    pag &&
    (pag.hasNext === true || (pag.page || page) < (pag.totalPages || 0))
  ) {
    nextCursor = String(page + 1);
  }

  return {
    items: items,
    nextCursor: nextCursor,
  };
}

export async function resolve(ref) {
  const id = slugFromRef(ref);
  if (!id) {
    throw kino.error("not_found", "ref inválido");
  }

  const pref = preferQuality();
  const cacheKey = streamCacheKey(id + ":" + pref);

  if (streamCacheEnabled()) {
    const cached = readStreamCache(cacheKey);
    // caché = un stream (objeto), no un array envuelto
    if (cached && cached.url) return cached;
    if (Array.isArray(cached) && cached[0] && cached[0].url) return cached[0];
  }

  const data = await apiGet("/videos/" + encodeURIComponent(id), {
    timeoutMs: 14000,
  });
  const v = data && (data.data || data);
  if (!v) {
    throw kino.error("unavailable", "sin datos para " + id, {
      userMessage:
        "No se pudo obtener el vídeo. Puede requerir cuenta o haber sido eliminado.",
    });
  }

  let candidates = buildStreamsFromVideo(v);
  if (!candidates.length) {
    throw kino.error("unavailable", "sin streams para " + id, {
      userMessage: "Este vídeo no tiene URL de reproducción disponible.",
    });
  }

  candidates = pickPreferred(candidates, pref);

  const primary = candidates[0];
  const rest = candidates.slice(1);

  // Kino espera el stream directo (NO { streams: [...] })
  const stream = {
    url: primary.url,
    mime: primary.mime || "video/mp4",
    label: primary.label || "PMVHaven",
    headers: primary.headers || streamHeaders(),
  };
  if (primary.height) stream.height = primary.height;

  if (rest.length) {
    stream.alternatives = rest.slice(0, 8).map(function (s) {
      const alt = {
        url: s.url,
        mime: s.mime || "video/mp4",
        label: s.label || "alt",
        headers: s.headers || streamHeaders(),
      };
      if (s.height) alt.height = s.height;
      return alt;
    });
  }

  if (streamCacheEnabled()) {
    writeStreamCache(cacheKey, stream, streamCacheTtlSec());
  }

  return stream;
}

// ---------------- screen UI ----------------

const SCR_TABS = [
  { id: "inicio", label: "Inicio", labelEn: "Home" },
  { id: "trending", label: "Tendencias", labelEn: "Trending" },
  { id: "popular", label: "Populares", labelEn: "Popular" },
  { id: "hmv", label: "HMV", labelEn: "HMV" },
  { id: "etiquetas", label: "Etiquetas", labelEn: "Tags" },
];

const SCR_PATHS = {
  trending: "trending",
  popular: "popular",
  hmv: "tag:hmv",
};

const SCR_TAGS = [
  { id: "hmv", label: "HMV", path: "tag:hmv" },
  { id: "tiktok", label: "TikTok", path: "tag:tiktok" },
  { id: "hypno", label: "Hypno", path: "tag:hypno" },
  { id: "korean", label: "Korean BJ", path: "tag:korean" },
  { id: "jav", label: "JAV", path: "tag:jav" },
  { id: "bbc", label: "BBC", path: "tag:bbc" },
  { id: "goon", label: "Goon", path: "tag:goon" },
  { id: "animated", label: "Animated", path: "tag:animated" },
  { id: "blowjob", label: "Blowjob", path: "tag:blowjob" },
  { id: "milf", label: "MILF", path: "tag:milf" },
  { id: "anal", label: "Anal", path: "tag:anal" },
  { id: "femdom", label: "Femdom", path: "tag:femdom" },
  { id: "cock-hero", label: "Cock Hero", path: "tag:cock hero" },
  { id: "fap-hero", label: "Fap Hero", path: "tag:fap hero" },
  { id: "blacked", label: "Blacked", path: "tag:blacked" },
  { id: "joi", label: "JOI", path: "tag:joi" },
];

const scrMemo = new Map();

function scrCardItem(it) {
  return {
    id: it.id,
    ref: it.ref || it.id,
    title: it.title,
    kind: "movie",
    poster: it.poster || undefined,
    adult: true,
  };
}

function scrTitleCard(it, keyPrefix) {
  const item = scrCardItem(it);
  return {
    type: "titleCard",
    key: (keyPrefix || "c") + "-" + item.id,
    size: "medium",
    item: item,
    adult: true,
  };
}

function scrTabBar(active) {
  return {
    type: "TabBar",
    key: "tabs",
    divider: false,
    value: active || "inicio",
    onChanged: "tab",
    tabs: SCR_TABS.map(function (t) {
      return { value: t.id, label: t.label, labelEn: t.labelEn };
    }),
  };
}

function scrRail(id, title, titleEn, items, ref) {
  if (!items || !items.length) return null;
  const safe = String(id).replace(/[^A-Za-z0-9_-]/g, "_");
  const children = [
    {
      type: "Row",
      key: "rail-h-" + safe,
      crossAxisAlignment: "center",
      children: [
        {
          type: "Text",
          style: "h4",
          flex: 1,
          text: title,
          textEn: titleEn || title,
        },
      ].concat(
        ref
          ? [
              {
                type: "TextButton",
                key: "more-" + safe,
                labelText: "Ver más",
                labelTextEn: "See more",
                onPressed: { go: { browse: { ref: ref, title: title } } },
              },
            ]
          : []
      ),
    },
    {
      type: "SingleChildScrollView",
      key: "rail-s-" + safe,
      direction: "horizontal",
      children: [
        {
          type: "Row",
          gap: 12,
          children: items.slice(0, 24).map(function (c) {
            return scrTitleCard(c, "r-" + safe);
          }),
        },
      ],
    },
  ];
  return {
    type: "Column",
    key: "rail-" + safe,
    gap: 8,
    children: children,
  };
}

function scrSkeletonHome() {
  return [
    { type: "Skeleton", shape: "card" },
    { type: "Skeleton", shape: "line" },
    { type: "Skeleton", shape: "card" },
  ];
}

function scrSearchAction() {
  return { go: { search: { q: "" } } };
}

async function scrFetchBrowse(ref, page) {
  const res = await browse(ref, page ? String(page) : undefined);
  return (res && res.items) || [];
}

async function scrLoadInicio() {
  const [newest, trending, popular, hmv] = await Promise.all([
    scrFetchBrowse("newest", 1).catch(function () {
      return [];
    }),
    scrFetchBrowse("trending", 1).catch(function () {
      return [];
    }),
    scrFetchBrowse("popular", 1).catch(function () {
      return [];
    }),
    scrFetchBrowse("tag:hmv", 1).catch(function () {
      return [];
    }),
  ]);
  return {
    rails: [
      {
        id: "newest",
        title: "Nuevos",
        titleEn: "Newest",
        items: newest,
        ref: "newest",
      },
      {
        id: "trending",
        title: "Tendencias",
        titleEn: "Trending",
        items: trending,
        ref: "trending",
      },
      {
        id: "popular",
        title: "Más vistos",
        titleEn: "Most viewed",
        items: popular,
        ref: "popular",
      },
      { id: "hmv", title: "HMV", titleEn: "HMV", items: hmv, ref: "tag:hmv" },
    ].filter(function (r) {
      return r.items && r.items.length;
    }),
  };
}

async function scrLoadGrid(ref) {
  const items = await scrFetchBrowse(ref, 1);
  return {
    items: items,
    path: ref,
    page: 1,
    hasMore: items.length >= 8,
  };
}

async function scrEnsure(key, force) {
  if (!force && scrMemo.has(key)) return scrMemo.get(key);
  let data;
  if (key === "inicio") data = await scrLoadInicio();
  else if (key === "etiquetas") data = { tags: SCR_TAGS };
  else if (SCR_PATHS[key]) data = await scrLoadGrid(SCR_PATHS[key]);
  else if (String(key).indexOf("tag:") === 0) {
    const id = String(key).slice(4);
    const tg = SCR_TAGS.find(function (t) {
      return t.id === id;
    });
    if (!tg) throw new Error("etiqueta desconocida");
    data = await scrLoadGrid(tg.path);
    data.tag = tg;
  } else data = await scrLoadInicio();
  scrMemo.set(key, data);
  return data;
}

function scrBuildBody(tab, data, st, lang) {
  const body = [];
  const failed = !!(st.failed && st.failed[tab]);

  if (!data && failed) {
    body.push({
      type: "errorState",
      icon: "error",
      title: lang === "en" ? "Could not load" : "No se pudo cargar",
      titleEn: "Could not load",
      body:
        lang === "en"
          ? "Check your connection and retry."
          : "Revisa la conexión e inténtalo de nuevo.",
      bodyEn: "Check your connection and retry.",
      action: {
        label: lang === "en" ? "Retry" : "Reintentar",
        labelEn: "Retry",
        onTap: "retry",
      },
    });
    return body;
  }

  if (!data) {
    return scrSkeletonHome();
  }

  if (tab === "inicio" && data.rails) {
    for (let i = 0; i < data.rails.length; i++) {
      const r = data.rails[i];
      const node = scrRail(r.id, r.title, r.titleEn, r.items, r.ref);
      if (node) body.push(node);
    }
    if (!body.length) {
      body.push({
        type: "emptyState",
        icon: "movie",
        title: lang === "en" ? "No titles yet" : "Sin títulos por ahora",
        titleEn: "No titles yet",
      });
    }
    return body;
  }

  if (tab === "etiquetas") {
    body.push({
      type: "Text",
      text: "Elige una etiqueta",
      textEn: "Pick a tag",
      style: "h4",
    });
    body.push({
      type: "Text",
      text: "Filtros como en pmvhaven.com",
      textEn: "Filters like on pmvhaven.com",
      style: "caption",
      color: "muted",
    });
    const tiles = (data.tags || SCR_TAGS).map(function (t) {
      return {
        type: "Card",
        key: "tag-" + t.id,
        span: { compact: 6, medium: 4, expanded: 3 },
        onTap: "openTag",
        arg: t.id,
        padding: { compact: 12, expanded: 16 },
        children: [
          {
            type: "Column",
            gap: 6,
            crossAxisAlignment: "center",
            children: [
              { type: "Icon", name: "filter_list", color: "primary" },
              {
                type: "Text",
                text: t.label,
                textEn: t.label,
                style: "label",
                textAlign: "center",
                maxLines: 2,
              },
            ],
          },
        ],
      };
    });
    body.push({
      type: "Row",
      key: "tag-grid",
      wrap: true,
      gap: 10,
      children: tiles,
    });
    return body;
  }

  // Grid de categoría o etiqueta
  const items = data.items || [];
  const heading =
    data.tag && data.tag.label
      ? data.tag.label
      : (
          SCR_TABS.find(function (t) {
            return t.id === tab;
          }) || {}
        ).label || "Catálogo";

  body.push({
    type: "Row",
    crossAxisAlignment: "center",
    children: [
      { type: "Text", text: heading, style: "h4", flex: 1 },
      {
        type: "IconButton",
        key: "grid-refresh",
        icon: "refresh",
        labelText: "Actualizar",
        labelTextEn: "Refresh",
        onPressed: "retry",
      },
    ],
  });

  if (!items.length) {
    body.push({
      type: "emptyState",
      icon: "movie",
      title: lang === "en" ? "No results" : "Sin resultados",
      titleEn: "No results",
    });
    return body;
  }

  body.push({
    type: "titleGrid",
    key: "grid",
    columns: 2,
    gap: 12,
    items: items.slice(0, MAX_VER_MAS).map(function (it) {
      return scrCardItem(it);
    }),
  });

  return body;
}

function scrView(ctx) {
  const st = (ctx && ctx.state) || {};
  const lang = (ctx && ctx.lang) || "es";
  const tv = !!(ctx && ctx.tv);

  let tab = st.tab || "inicio";
  if (st.tagView) {
    // vista de etiqueta dentro de etiquetas
    tab = "tag:" + st.tagView;
  } else if (
    !SCR_TABS.some(function (t) {
      return t.id === tab;
    })
  ) {
    tab = "inicio";
  }

  const memoKey = st.tagView ? "tag:" + st.tagView : tab;
  const data = scrMemo.get(memoKey) || null;

  const pageChildren = [];
  pageChildren.push(scrTabBar(st.tagView ? "etiquetas" : tab === "tag:" + (st.tagView || "") ? "etiquetas" : tab));

  if (st.tagView) {
    pageChildren.push({
      type: "Row",
      crossAxisAlignment: "center",
      children: [
        {
          type: "IconButton",
          key: "back-tag",
          icon: "arrow_back",
          labelText: "Atrás",
          labelTextEn: "Back",
          onPressed: "backTag",
        },
        {
          type: "Text",
          text:
            (
              SCR_TAGS.find(function (t) {
                return t.id === st.tagView;
              }) || {}
            ).label || st.tagView,
          style: "h4",
          flex: 1,
        },
      ],
    });
  }

  const bodyParts = scrBuildBody(memoKey, data, st, lang);
  for (let i = 0; i < bodyParts.length; i++) pageChildren.push(bodyParts[i]);

  const root = {
    type: "Column",
    key: "page",
    gap: 12,
    padding: 16,
    children: pageChildren,
  };

  if (!tv) {
    root.floatingActionButton = {
      type: "FloatingActionButton",
      key: "searchFab",
      icon: "search",
      tooltip: "Buscar",
      tooltipEn: "Search",
      onPressed: scrSearchAction(),
    };
  }

  // Mientras carga, sondear hasta tener datos
  if (!data && !(st.failed && st.failed[memoKey])) {
    root.every = { ms: 400, event: "tick" };
  }

  return root;
}

export async function screen(ctx) {
  await null;
  return scrView(ctx && typeof ctx === "object" ? ctx : {});
}

export async function screenEvent(ev) {
  await null;
  const e = ev && typeof ev === "object" ? ev : {};
  const name = e.name;
  const st = e.state || {};
  const lang = e.lang || "es";
  const value = e.value;
  const arg = e.arg;

  const currentKey = st.tagView
    ? "tag:" + st.tagView
    : SCR_TABS.some(function (t) {
        return t.id === st.tab;
      })
      ? st.tab
      : "inicio";

  if (name === "open" || name === "tick") {
    const key = currentKey;
    if (scrMemo.has(key))
      return name === "open"
        ? { state: { tab: st.tab || "inicio", v: Date.now() } }
        : null;
    const failed = Object.assign({}, st.failed || {});
    try {
      await scrEnsure(key, false);
      delete failed[key];
      return {
        state: { failed: failed, tab: st.tab || "inicio", v: Date.now() },
      };
    } catch (err) {
      failed[key] = true;
      log("screen load", key, String(err && err.message ? err.message : err));
      return {
        state: { failed: failed, v: Date.now() },
        toast: lang === "en" ? "Could not load" : "No se pudo cargar",
      };
    }
  }

  if (name === "tab") {
    const tab = SCR_TABS.some(function (t) {
      return t.id === value;
    })
      ? value
      : "inicio";
    const key = tab;
    if (tab !== "etiquetas" && !scrMemo.has(key)) {
      try {
        await scrEnsure(key, false);
      } catch (err) {
        const failed = Object.assign({}, st.failed || {});
        failed[key] = true;
        return {
          state: { tab: tab, tagView: null, failed: failed, v: Date.now() },
          toast: lang === "en" ? "Could not load" : "No se pudo cargar",
        };
      }
    }
    return { state: { tab: tab, tagView: null, v: Date.now() } };
  }

  if (name === "openTag") {
    const id = String(arg || value || "");
    const tg = SCR_TAGS.find(function (t) {
      return t.id === id;
    });
    if (!tg) {
      return {
        toast: lang === "en" ? "Unknown tag" : "Etiqueta desconocida",
      };
    }
    const key = "tag:" + id;
    try {
      await scrEnsure(key, false);
      const failed = Object.assign({}, st.failed || {});
      delete failed[key];
      return {
        state: {
          tagView: id,
          tab: "etiquetas",
          failed: failed,
          v: Date.now(),
        },
      };
    } catch (err) {
      return {
        toast:
          lang === "en" ? "Could not load tag" : "No se pudo cargar la etiqueta",
      };
    }
  }

  if (name === "backTag") {
    return { state: { tagView: null, tab: "etiquetas" } };
  }

  if (name === "retry") {
    const key = currentKey;
    scrMemo.delete(key);
    const failed = Object.assign({}, st.failed || {});
    delete failed[key];
    try {
      await scrEnsure(key, true);
      return { state: { failed: failed, v: Date.now() } };
    } catch (err) {
      failed[key] = true;
      return {
        state: { failed: failed, v: Date.now() },
        toast: lang === "en" ? "Could not load" : "No se pudo cargar",
      };
    }
  }

  return null;
}
