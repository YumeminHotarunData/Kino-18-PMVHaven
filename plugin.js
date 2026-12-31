/// <reference path="./kino.d.ts" />

/**
 * PMVHaven for Kino v1.0.0
 * PMV / HMV community — https://pmvhaven.com/
 * API JSON directa (MP4 en S3). Solo +18.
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

function readStreamCache(key) {
  try {
    if (!kino.storage || !kino.storage.get) return null;
    const raw = kino.storage.get(key);
    if (!raw) return null;
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!o || !o.url || !o.exp) return null;
    if (Date.now() > o.exp) {
      try {
        kino.storage.remove(key);
      } catch (_) {}
      return null;
    }
    return o;
  } catch (_) {
    return null;
  }
}

function writeStreamCache(key, stream, ttlSec) {
  try {
    if (!kino.storage || !kino.storage.set) return;
    const o = {
      url: stream.url,
      mime: stream.mime || "video/mp4",
      headers: stream.headers || undefined,
      exp: Date.now() + (ttlSec || streamCacheTtlSec()) * 1000,
    };
    kino.storage.set(key, JSON.stringify(o));
  } catch (_) {}
}

function streamFromCache(hit) {
  if (!hit || !hit.url) return null;
  return {
    url: hit.url,
    mime: hit.mime || "video/mp4",
    headers: hit.headers || { Referer: HOST + "/", "User-Agent": UA },
  };
}

// ---------------- mapeo items ----------------

function itemDeVideo(v) {
  if (!v || !v._id) return null;
  const id = String(v._id);
  const title = quitarEspacios(v.title) || id;
  const poster =
    (v.thumbnailUrl && String(v.thumbnailUrl)) ||
    (v.thumbnailSizes &&
      v.thumbnailSizes.lg &&
      v.thumbnailSizes.lg.url) ||
    (v.thumbnailSizes &&
      v.thumbnailSizes.md &&
      v.thumbnailSizes.md.url) ||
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
  // full url
  const m = r.match(/\/video\/([^\/?#]+)/i);
  if (m) r = m[1];
  // slug_id form
  const m2 = r.match(/_([a-f0-9]{20,})$/i);
  if (m2) return m2[1];
  // pure id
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
  const hasNext = pag && (pag.hasNext === true || (pag.page || page) < (pag.totalPages || 0));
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
    // fallback: treat as tag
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
    nextCursor = undefined; // trending is period-based, no stable pages
  } else if (pag && (pag.hasNext === true || (pag.page || page) < (pag.totalPages || 0))) {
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

  if (streamCacheEnabled()) {
    const hit = readStreamCache(streamCacheKey(id));
    if (hit) {
      const s = streamFromCache(hit);
      if (s) return { streams: [s] };
    }
  }

  const data = await apiGet("/videos/" + encodeURIComponent(id), {
    timeoutMs: 14000,
  });
  const v = data && (data.data || data);
  if (!v || !v.videoUrl) {
    throw kino.error("unavailable", "sin videoUrl para " + id, {
      userMessage: "No se pudo obtener el vídeo. Puede requerir cuenta o haber sido eliminado.",
    });
  }

  const stream = {
    url: String(v.videoUrl),
    mime: v.contentType || "video/mp4",
    headers: {
      Referer: HOST + "/",
      "User-Agent": UA,
      Origin: HOST,
    },
  };

  if (streamCacheEnabled()) {
    writeStreamCache(streamCacheKey(id), stream, streamCacheTtlSec());
  }

  return { streams: [stream] };
}

// ---------------- screen UI (estilo HispaJAV / AnimeAV1) ----------------

const SCR_TABS = [
  { id: "inicio", label: "Inicio", labelEn: "Home" },
  { id: "trending", label: "Tendencias", labelEn: "Trending" },
  { id: "popular", label: "Populares", labelEn: "Popular" },
  { id: "hmv", label: "HMV", labelEn: "HMV" },
  { id: "etiquetas", label: "Etiquetas", labelEn: "Tags" },
];

const SCR_TAGS = [
  { id: "hmv", label: "HMV", path: "tag:hmv", icon: "music_note" },
  { id: "tiktok", label: "TikTok", path: "tag:tiktok", icon: "videocam" },
  { id: "hypno", label: "Hypno", path: "tag:hypno", icon: "psychology" },
  { id: "korean", label: "Korean BJ", path: "tag:korean", icon: "person" },
  { id: "jav", label: "JAV", path: "tag:jav", icon: "movie" },
  { id: "bbc", label: "BBC", path: "tag:bbc", icon: "label" },
  { id: "goon", label: "Goon", path: "tag:goon", icon: "favorite" },
  { id: "animated", label: "Animated", path: "tag:animated", icon: "animation" },
  { id: "blowjob", label: "Blowjob", path: "tag:blowjob", icon: "label" },
  { id: "milf", label: "MILF", path: "tag:milf", icon: "person" },
  { id: "anal", label: "Anal", path: "tag:anal", icon: "label" },
  { id: "femdom", label: "Femdom", path: "tag:femdom", icon: "lock" },
  { id: "cock-hero", label: "Cock Hero", path: "tag:cock hero", icon: "sports_esports" },
  { id: "fap-hero", label: "Fap Hero", path: "tag:fap hero", icon: "sports_esports" },
  { id: "blacked", label: "Blacked", path: "tag:blacked", icon: "label" },
  { id: "joi", label: "JOI", path: "tag:joi", icon: "headphones" },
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

function scrLogo() {
  return {
    type: "Row",
    key: "logo",
    gap: 10,
    crossAxisAlignment: "center",
    children: [
      { type: "Icon", name: "movie", color: "primary" },
      {
        type: "Text",
        key: "logoText",
        text: "PMVHaven",
        textEn: "PMVHaven",
        style: "h4",
        bold: true,
      },
    ],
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

function scrTagTile(tag) {
  return {
    type: "Card",
    key: "tag-" + tag.id,
    onTap: "openTag",
    arg: tag.id,
    padding: 12,
    children: [
      {
        type: "Column",
        gap: 8,
        crossAxisAlignment: "center",
        children: [
          {
            type: "Icon",
            name: "label",
            color: "primary",
          },
          {
            type: "Text",
            text: tag.label,
            textEn: tag.label,
            style: "label",
            textAlign: "center",
            maxLines: 2,
          },
        ],
      },
    ],
  };
}

function scrSkeletonHome() {
  return [
    { type: "Skeleton", shape: "card" },
    { type: "Skeleton", shape: "line" },
    { type: "Skeleton", shape: "card" },
  ];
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
  return { newest: newest, trending: trending, popular: popular, hmv: hmv };
}

function scrBuildInicio(data) {
  const children = [scrLogo(), scrTabBar("inicio")];
  if (!data) {
    children.push.apply(children, scrSkeletonHome());
    return {
      type: "Column",
      key: "root",
      gap: 16,
      padding: 16,
      children: children,
    };
  }
  const rails = [
    scrRail("newest", "Nuevos", "Newest", data.newest, "newest"),
    scrRail("trending", "Tendencias", "Trending", data.trending, "trending"),
    scrRail("popular", "Más vistos", "Most viewed", data.popular, "popular"),
    scrRail("hmv", "HMV", "HMV", data.hmv, "tag:hmv"),
  ].filter(Boolean);
  if (!rails.length) {
    children.push({
      type: "Text",
      text: "No se pudieron cargar los vídeos. Reintenta.",
      textEn: "Could not load videos. Try again.",
      style: "body",
    });
  } else {
    children.push.apply(children, rails);
  }
  return {
    type: "Column",
    key: "root",
    gap: 16,
    padding: 16,
    children: children,
  };
}

function scrBuildGrid(activeTab, items, title, titleEn, emptyMsg) {
  const children = [scrLogo(), scrTabBar(activeTab)];
  if (title) {
    children.push({
      type: "Text",
      key: "grid-title",
      text: title,
      textEn: titleEn || title,
      style: "h4",
      bold: true,
    });
  }
  if (!items || !items.length) {
    children.push({
      type: "Text",
      text: emptyMsg || "Sin resultados",
      textEn: "No results",
      style: "body",
    });
  } else {
    children.push({
      type: "titleGrid",
      key: "grid",
      columns: 2,
      gap: 12,
      items: items.slice(0, MAX_VER_MAS).map(function (it) {
        return scrCardItem(it);
      }),
    });
  }
  return {
    type: "Column",
    key: "root",
    gap: 16,
    padding: 16,
    children: children,
  };
}

function scrBuildEtiquetas() {
  const children = [
    scrLogo(),
    scrTabBar("etiquetas"),
    {
      type: "Text",
      key: "tags-title",
      text: "Etiquetas populares",
      textEn: "Popular tags",
      style: "h4",
      bold: true,
    },
    {
      type: "Grid",
      key: "tags-grid",
      columns: 3,
      gap: 10,
      children: SCR_TAGS.map(function (t) {
        return scrTagTile(t);
      }),
    },
  ];
  return {
    type: "Column",
    key: "root",
    gap: 16,
    padding: 16,
    children: children,
  };
}

export async function screen(ctx) {
  const action = (ctx && ctx.action) || "open";
  const arg = ctx && ctx.arg;
  const state = (ctx && ctx.state) || {};
  let tab = state.tab || "inicio";

  if (action === "tab" && arg) {
    tab = String(arg);
  }
  if (action === "openTag" && arg) {
    const tag = SCR_TAGS.find(function (t) {
      return t.id === arg;
    });
    const ref = tag ? tag.path : "tag:" + arg;
    const label = tag ? tag.label : String(arg);
    return {
      state: { tab: "etiquetas" },
      go: { browse: { ref: ref, title: label } },
    };
  }

  // FAB search (móvil)
  if (action === "search" || action === "openSearch") {
    return {
      state: { tab: tab },
      go: { search: {} },
    };
  }

  if (tab === "etiquetas") {
    return {
      state: { tab: "etiquetas" },
      body: scrBuildEtiquetas(),
      floatingActionButton: {
        icon: "search",
        onPressed: "search",
      },
    };
  }

  if (tab === "trending") {
    let items = scrMemo.get("trending");
    if (!items) {
      items = await scrFetchBrowse("trending", 1).catch(function () {
        return [];
      });
      scrMemo.set("trending", items);
    }
    return {
      state: { tab: "trending" },
      body: scrBuildGrid(
        "trending",
        items,
        "Tendencias",
        "Trending",
        "No hay tendencias ahora."
      ),
      floatingActionButton: {
        icon: "search",
        onPressed: "search",
      },
    };
  }

  if (tab === "popular") {
    let items = scrMemo.get("popular");
    if (!items) {
      items = await scrFetchBrowse("popular", 1).catch(function () {
        return [];
      });
      scrMemo.set("popular", items);
    }
    return {
      state: { tab: "popular" },
      body: scrBuildGrid(
        "popular",
        items,
        "Más vistos",
        "Most viewed",
        "Sin resultados."
      ),
      floatingActionButton: {
        icon: "search",
        onPressed: "search",
      },
    };
  }

  if (tab === "hmv") {
    let items = scrMemo.get("hmv");
    if (!items) {
      items = await scrFetchBrowse("tag:hmv", 1).catch(function () {
        return [];
      });
      scrMemo.set("hmv", items);
    }
    return {
      state: { tab: "hmv" },
      body: scrBuildGrid("hmv", items, "HMV", "HMV", "Sin resultados."),
      floatingActionButton: {
        icon: "search",
        onPressed: "search",
      },
    };
  }

  // inicio
  let data = scrMemo.get("inicio");
  if (!data) {
    data = await scrLoadInicio();
    scrMemo.set("inicio", data);
  }
  return {
    state: { tab: "inicio" },
    body: scrBuildInicio(data),
    floatingActionButton: {
      icon: "search",
      onPressed: "search",
    },
  };
}
