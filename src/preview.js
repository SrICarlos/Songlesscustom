const CACHE_KEY = "songless_previews";
const STOREFRONTS = ["ES", "US", "GB", "MX"];
const SEARCH_TIMEOUT_MS = 8000;
const RETRY_DELAY_MS = 800;
const RESULT_LIMIT = 25;
const NOT_FOUND_TTL_MS = 5 * 60 * 1000;   // no insistir en la misma sesión
const FALLBACK_ENDPOINT = "/api/preview";  // Worker → Deezer

// Evita búsquedas duplicadas de la misma canción a la vez.
const pending = new Map();
// Canciones que no se encontraron (solo en memoria, caducan).
const notFound = new Map();


// Quita tildes, símbolos y mayúsculas. Conserva letras de cualquier alfabeto
// (japonés, coreano, cirílico...) para que esos títulos no queden vacíos.
function normalize(text) {
    return String(text)
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

// "Canción (feat. X) - Remastered 2011" → "cancion"
function baseTitle(text) {
    const cleaned = normalize(
        String(text)
            .replace(/\(.*?\)|\[.*?\]/g, " ")
            .replace(/\s[-–—]\s.*$/, " ")
    );

    // Si al limpiar no queda nada, se usa el título completo.
    return cleaned || normalize(text);
}

function cleanTitleForSearch(text) {
    return String(text)
        .replace(/\(.*?\)|\[.*?\]/g, " ")
        .replace(/\s[-–—]\s.*$/, " ")
        .replace(/\s+/g, " ")
        .trim() || String(text).trim();
}

function words(text) {
    return normalize(text).split(" ").filter(Boolean);
}

function readCache() {
    try {
        return JSON.parse(localStorage.getItem(CACHE_KEY)) || {};
    } catch (error) {
        return {};
    }
}

function saveToCache(spotifyId, url) {
    try {
        const cache = readCache();
        cache[spotifyId] = url;
        localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch (error) {
        // Sin almacenamiento: simplemente no se guarda en caché.
    }
}

// Segunda fuente: el Worker busca en Deezer. Devuelve la URL o null.
// Estas URLs caducan, así que no se guardan en localStorage.
async function fetchFallbackPreview(title, artist) {
    const url = new URL(FALLBACK_ENDPOINT, window.location.origin);

    url.searchParams.set("title", title);
    url.searchParams.set("artist", artist);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

    try {
        const response = await fetch(url, { signal: controller.signal });

        if (response.status === 404) return { url: null, failed: false };
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const data = await response.json();

        return { url: data.previewUrl || null, failed: false };
    } catch (error) {
        console.warn("Preview: la fuente de respaldo falló:", error.message);

        return { url: null, failed: true };
    } finally {
        clearTimeout(timer);
    }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


// Devuelve la lista de resultados, o lanza un error si iTunes falla
// (límite de peticiones, red, etc.) para poder distinguirlo de "no existe".
async function searchItunes(term, country) {
    const url = new URL("https://itunes.apple.com/search");

    url.searchParams.set("term", term);
    url.searchParams.set("media", "music");
    url.searchParams.set("entity", "song");
    url.searchParams.set("limit", String(RESULT_LIMIT));
    url.searchParams.set("country", country);

    for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

        try {
            const response = await fetch(url, { signal: controller.signal });

            // 403/429/5xx: iTunes limita las peticiones. Se reintenta una vez.
            if (!response.ok) {
                if (attempt === 0 && (response.status === 403 || response.status === 429 || response.status >= 500)) {
                    await wait(RETRY_DELAY_MS);
                    continue;
                }

                throw new Error(`iTunes HTTP ${response.status}`);
            }

            const data = await response.json();

            return Array.isArray(data.results) ? data.results : [];
        } catch (error) {
            if (attempt === 0) {
                await wait(RETRY_DELAY_MS);
                continue;
            }

            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    return [];
}


// ¿Coincide el artista? Acepta que uno contenga al otro ("Post Malone" y
// "Post Malone & Swae Lee") o que compartan alguna palabra significativa.
function artistMatches(found, wanted) {
    const a = normalize(found);
    const b = normalize(wanted);

    if (!a || !b) return false;
    if (a.includes(b) || b.includes(a)) return true;

    const aWords = new Set(words(found).filter((w) => w.length > 2));

    return words(wanted).some((w) => w.length > 2 && aWords.has(w));
}

// Busca el mejor resultado con previewUrl. Niveles, de más a menos estricto:
//   1. título igual (sin paréntesis ni "- Remastered") y artista coincide
//   2. el título de uno empieza por el del otro y el artista coincide
// Nunca se acepta otro artista: preferible sin audio que una versión ajena.
function findMatch(results, title, artist) {
    const wantedTitle = baseTitle(title);
    const candidates = results.filter((item) => item.previewUrl && item.trackName);

    const sameTitle = (item) => baseTitle(item.trackName) === wantedTitle;
    const similarTitle = (item) => {
        const found = baseTitle(item.trackName);

        return found.startsWith(wantedTitle) || wantedTitle.startsWith(found);
    };
    const sameArtist = (item) => artistMatches(item.artistName, artist);

    return (
        candidates.find((item) => sameTitle(item) && sameArtist(item)) ||
        candidates.find((item) => similarTitle(item) && sameArtist(item) && wantedTitle.length >= 4) ||
        null
    );
}


async function lookup(spotifyId, title, artist) {
    const cached = readCache()[spotifyId];

    if (cached) return cached;

    const missedAt = notFound.get(spotifyId);

    if (missedAt && Date.now() - missedAt < NOT_FOUND_TTL_MS) return null;

    const firstArtist = String(artist).split(",")[0].trim();
    const cleanTitle = cleanTitleForSearch(title);

    // Primero título limpio + artista; después solo el título como respaldo.
    const terms = [...new Set([`${cleanTitle} ${firstArtist}`, `${title} ${firstArtist}`])];

    let failedRequests = 0;
    let totalRequests = 0;

    for (const country of STOREFRONTS) {
        for (const term of terms) {
            totalRequests++;

            try {
                const results = await searchItunes(term, country);
                const match = findMatch(results, title, firstArtist);

                if (match) {
                    saveToCache(spotifyId, match.previewUrl);
                    return match.previewUrl;
                }
            } catch (error) {
                failedRequests++;
                console.warn(`Preview: iTunes falló (${country}, "${term}"):`, error.message);

                // Si iTunes está limitando o caído, seguir solo alarga la espera.
                if (failedRequests >= 2) break;
            }
        }

        if (failedRequests >= 2) break;

        // Si la tienda principal ya respondió bien y no hay nada, las demás
        // casi nunca lo tienen: se mira una más y se corta.
        if (country === STOREFRONTS[1] && failedRequests === 0) break;
    }

    // iTunes no la tiene (o falló): se prueba con Deezer a través del Worker.
    const fallback = await fetchFallbackPreview(title, firstArtist);

    if (fallback.url) return fallback.url;

    // Solo se recuerda como "no encontrada" si las fuentes respondieron de
    // verdad; si fallaron por límite o por red, se podrá reintentar enseguida.
    if (failedRequests < totalRequests && !fallback.failed) {
        notFound.set(spotifyId, Date.now());
    }

    console.warn(
        `Preview: sin audio para "${title}" — ${artist} ` +
        `(${failedRequests}/${totalRequests} peticiones fallaron)`
    );

    return null;
}


// Devuelve la URL de la preview de 30 s, o null si no se encuentra.
export function getPreviewUrl({ spotifyId, title, artist, previewUrl }) {
    if (previewUrl) return Promise.resolve(previewUrl);

    if (!pending.has(spotifyId)) {
        const promise = lookup(spotifyId, title, artist).finally(() => {
            pending.delete(spotifyId);
        });

        pending.set(spotifyId, promise);
    }

    return pending.get(spotifyId);
}

// Solo para pruebas
export const _test = { findMatch, baseTitle, normalize };