// =====================================================
// preview-endpoint.js — Segunda fuente de audio (Deezer)
//
// Cuando iTunes no tiene la canción, el navegador pide:
//   GET /api/preview?title=La+Zona&artist=Bad+Bunny
// y el Worker busca en Deezer (API pública, sin clave) y devuelve:
//   { "previewUrl": "https://...mp3", "source": "deezer" }   o   404 { "error": "not_found" }
//
// Se hace desde el Worker porque la API de Deezer no admite peticiones
// directas desde el navegador (CORS).
//
// Las URLs de preview de Deezer llevan un token que caduca, por eso se
// guardan poco tiempo en la caché y el frontend no las guarda en localStorage.
// =====================================================

const DEEZER_SEARCH = "https://api.deezer.com/search";
const MAX_FIELD_LENGTH = 150;
const FOUND_CACHE_SECONDS = 600;       // 10 min: el token de la URL caduca
const MISSING_CACHE_SECONDS = 3600;    // las que no existen se repiten menos


function normalize(text) {
    return String(text)
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function baseTitle(text) {
    const cleaned = normalize(
        String(text)
            .replace(/\(.*?\)|\[.*?\]/g, " ")
            .replace(/\s[-–—]\s.*$/, " ")
    );

    return cleaned || normalize(text);
}

function artistMatches(found, wanted) {
    const a = normalize(found);
    const b = normalize(wanted);

    if (!a || !b) return false;
    if (a.includes(b) || b.includes(a)) return true;

    const aWords = new Set(a.split(" ").filter((w) => w.length > 2));

    return b.split(" ").some((w) => w.length > 2 && aWords.has(w));
}

// Mismo criterio que el frontend: título igual (o uno empieza por el otro)
// y artista que coincide. Nunca se acepta otro artista.
export function pickTrack(tracks, title, artist) {
    const wanted = baseTitle(title);
    const usable = tracks.filter((t) => t.preview && t.title && t.artist?.name);

    return (
        usable.find((t) => baseTitle(t.title) === wanted && artistMatches(t.artist.name, artist)) ||
        usable.find((t) => {
            const found = baseTitle(t.title);

            return wanted.length >= 4 &&
                (found.startsWith(wanted) || wanted.startsWith(found)) &&
                artistMatches(t.artist.name, artist);
        }) ||
        null
    );
}

function json(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...headers }
    });
}

async function searchDeezer(query) {
    const url = new URL(DEEZER_SEARCH);

    url.searchParams.set("q", query);
    url.searchParams.set("limit", "15");

    const response = await fetch(url);

    if (!response.ok) throw new Error(`deezer_http_${response.status}`);

    const data = await response.json();

    // Deezer avisa de sus errores (por ejemplo, límite de uso) con HTTP 200.
    if (data.error) throw new Error("deezer_error");

    return Array.isArray(data.data) ? data.data : [];
}

export async function handlePreviewRequest(request, env, ctx) {
    if (request.method !== "GET") {
        return json({ error: "method_not_allowed" }, 405, { Allow: "GET" });
    }

    const url = new URL(request.url);
    const title = String(url.searchParams.get("title") || "").replace(/\s+/g, " ").trim();
    const artist = String(url.searchParams.get("artist") || "").replace(/\s+/g, " ").trim();

    if (!title || !artist || title.length > MAX_FIELD_LENGTH || artist.length > MAX_FIELD_LENGTH) {
        return json({ error: "invalid_query" }, 400);
    }

    const cache = typeof caches !== "undefined" ? caches.default : null;
    const cacheKey = new Request(
        `${url.origin}/api/preview?title=${encodeURIComponent(normalize(title))}&artist=${encodeURIComponent(normalize(artist))}`
    );

    if (cache) {
        const hit = await cache.match(cacheKey);

        if (hit) return hit;
    }

    try {
        const cleanTitle = title.replace(/\(.*?\)|\[.*?\]/g, " ").replace(/\s[-–—]\s.*$/, " ").replace(/\s+/g, " ").trim() || title;

        // Búsqueda precisa primero y una general después.
        const queries = [
            `artist:"${artist.replace(/"/g, "")}" track:"${cleanTitle.replace(/"/g, "")}"`,
            `${cleanTitle} ${artist}`
        ];

        let match = null;

        for (const query of queries) {
            match = pickTrack(await searchDeezer(query), title, artist);

            if (match) break;
        }

        const response = match
            ? json({ previewUrl: match.preview, source: "deezer" }, 200, {
                "Cache-Control": `public, max-age=${FOUND_CACHE_SECONDS}`
            })
            : json({ error: "not_found" }, 404, {
                "Cache-Control": `public, max-age=${MISSING_CACHE_SECONDS}`
            });

        if (cache) {
            const store = cache.put(cacheKey, response.clone());

            if (ctx?.waitUntil) ctx.waitUntil(store);
            else await store;
        }

        return response;
    } catch (error) {
        console.error("Preview:", error.message);

        // Fallos de Deezer: no se cachean para poder reintentar.
        return json({ error: "preview_failed" }, 502);
    }
}