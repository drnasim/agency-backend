const crypto = require('crypto');

const makeId = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 20);
const parseAttributes = (line) => {
    const attrs = {};
    const pattern = /([\w-]+)=(?:"([^"]*)"|'([^']*)'|([^\s,]*))/g;
    let match;
    while ((match = pattern.exec(line))) attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? '';
    return attrs;
};
const findInfoComma = (line) => {
    let quote = '';
    for (let index = 0; index < line.length; index += 1) {
        const char = line[index];
        if ((char === '"' || char === "'") && (!quote || quote === char)) quote = quote ? '' : char;
        else if (char === ',' && !quote) return index;
    }
    return -1;
};
const inferLanguage = (value) => {
    const languages = [
        ['English', /\b(?:english|eng)\b/i], ['Hindi', /\b(?:hindi|hin)\b/i], ['Arabic', /\b(?:arabic|ara)\b/i],
        ['Bangla', /\b(?:bangla|bengali)\b/i], ['Tamil', /\btamil\b/i], ['Telugu', /\btelugu\b/i],
        ['Malayalam', /\bmalayalam\b/i], ['Urdu', /\burdu\b/i], ['Punjabi', /\bpunjabi\b/i], ['Marathi', /\bmarathi\b/i],
        ['Spanish', /\bspanish\b/i], ['French', /\bfrench\b/i], ['German', /\bgerman\b/i], ['Portuguese', /\bportuguese\b/i],
        ['Russian', /\brussian\b/i], ['Chinese', /\bchinese\b/i], ['Japanese', /\bjapanese\b/i], ['Korean', /\bkorean\b/i]
    ];
    return languages.find(([, pattern]) => pattern.test(String(value || '')))?.[0] || '';
};

const normalizeContentLabel = value => String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const inferKnownContentType = value => {
    const label = normalizeContentLabel(value);
    if (/\b(?:fm|am)?\s*radio(?:\s+station)?s?\b/.test(label)) return 'fm-radio';
    if (/\b(?:web\s+series|web\s+shows?|ott\s+series|series)\b/.test(label)) return 'web-series';
    if (/\b(?:movies?|films?|cinema|vod)\b/.test(label)) return 'movies';
    if (/\b(?:tv|television)\s+shows?\b|\b(?:reality|talk|game)\s+shows?\b|\b(?:tvshow|show|episode)s?\b/.test(label)) return 'tv-shows';
    return '';
};

const classifyPlaylistContent = (typeHint, group, name) => {
    const explicit = normalizeContentLabel(typeHint);
    const groupLabel = normalizeContentLabel(group);
    if (explicit === 'other') return 'other';
    if (/^(?:live|live tv|tv|television|channel|channels|linear|linear tv)$/.test(explicit)) return 'channels';
    const explicitType = inferKnownContentType(explicit);
    const groupType = inferKnownContentType(groupLabel);
    if (explicitType && !(groupType === 'tv-shows' && /^(?:tv )?series$/.test(explicit))) return explicitType;
    if (groupType) return groupType;
    if (explicit) {
        const slug = explicit.replace(/\s+/g, '-').slice(0, 48);
        return slug ? `other-${slug}` : 'other';
    }

    if (/\b(?:documentaries|documentary|anime|cartoons?|music videos?)\b/.test(groupLabel)) {
        const slug = groupLabel.match(/\b(?:documentaries|documentary|anime|cartoons?|music videos?)\b/)?.[0] || 'other';
        return `other-${slug.replace(/\s+/g, '-')}`;
    }

    // Names are a fallback for uncategorized entries where no useful group-title exists.
    if (!groupLabel || groupLabel === 'uncategorized') {
        const nameType = inferKnownContentType(name);
        if (nameType) return nameType;
    }
    return 'channels';
};

const publicM3uConfig = config => {
    const categoryNameById = new Map((config.categories || []).map(category => [category.id, category.name]));
    return {
        categories: (config.categories || []).map(({ id, name, visible, order }) => ({ id, name, visible, order })),
        playlists: (config.playlists || []).map(playlist => ({
            id: playlist.id, name: playlist.name, status: playlist.status || 'working', error: playlist.error || '',
            channelCount: (playlist.channels || []).length,
            channels: (playlist.channels || []).map(channel => {
                const sourceGroup = channel.sourceGroup || categoryNameById.get(channel.categoryId) || 'Uncategorized';
                return {
                    id: channel.id, name: channel.name, displayName: channel.displayName, tvgId: channel.tvgId, tvgName: channel.tvgName,
                    logo: channel.logo, categoryId: channel.categoryId, sourceGroup,
                    contentType: channel.contentType || classifyPlaylistContent('', sourceGroup, channel.name),
                    language: channel.language, enabled: channel.enabled, visible: channel.visible, order: channel.order, missingFromPlaylist: channel.missingFromPlaylist,
                    sourceCount: (channel.sources || []).length,
                    sourceIds: (channel.sources || []).map(source => source.id)
                };
            })
        }))
    };
};

const parseM3u = (input, playlistId) => {
    const text = String(input || '').replace(/^\uFEFF/, '');
    if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('This file is not a valid M3U playlist.');
    if (Buffer.byteLength(text, 'utf8') > 5 * 1024 * 1024) throw new Error('Playlist files must be smaller than 5 MB.');
    const lines = text.split(/\r?\n/);
    const channels = [];
    let current = null;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('#EXTINF:')) {
            const comma = findInfoComma(line);
            const attrs = parseAttributes(comma < 0 ? line : line.slice(0, comma));
            const name = (comma < 0 ? attrs['tvg-name'] : line.slice(comma + 1)).trim() || attrs['tvg-name'] || 'Untitled channel';
            const language = String(attrs['tvg-language'] || attrs['audio-track'] || '').trim().slice(0, 80) || inferLanguage(name);
            current = { name: name.slice(0, 200), tvgId: String(attrs['tvg-id'] || '').slice(0, 200), tvgName: String(attrs['tvg-name'] || '').slice(0, 200), logo: safeLogo(attrs['tvg-logo']), group: String(attrs['group-title'] || '').trim().slice(0, 120) || 'Uncategorized', language, contentTypeHint: attrs['tvg-type'] || attrs['content-type'] || attrs['media-type'] || '', url: '', attrs };
        } else if (line.startsWith('#EXTGRP:') && current) {
            current.group = line.slice(8).trim().slice(0, 120) || 'Uncategorized';
        } else if (line.startsWith('#EXTVLCOPT:audio-track=') && current && !current.language) {
            current.language = line.slice('#EXTVLCOPT:audio-track='.length).trim().slice(0, 80);
        } else if (!line.startsWith('#') && current) {
            try {
                const url = new URL(line);
                if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
                current.url = url.toString();
                // Group duplicates only when the provider supplies a stable tvg-id and the language matches.
                const identity = current.tvgId
                    ? `${current.tvgId.toLowerCase()}|${current.language.toLowerCase()}`
                    : `${current.name.toLowerCase()}|${current.language.toLowerCase()}|${current.url}`;
                const id = makeId(`${playlistId}|${identity}`);
                let channel = channels.find(item => item.id === id);
                if (!channel) {
                    channel = { id, name: current.name, displayName: current.name, tvgId: current.tvgId, tvgName: current.tvgName, logo: current.logo, categoryId: '', sourceGroup: current.group, contentType: classifyPlaylistContent(current.contentTypeHint, current.group, current.name), language: current.language, enabled: true, visible: true, order: channels.length, sources: [] };
                    channels.push(channel);
                }
                if (!channel.sources.some(source => source.url === current.url)) channel.sources.push({ id: makeId(`${id}|${current.url}`), url: current.url });
            } catch {
                // Ignore malformed or credential-bearing URLs; keep parsing the rest of the playlist.
            }
            current = null;
        }
    }
    const groups = [];
    for (const channel of channels) {
        let category = groups.find(item => item.name.toLowerCase() === channel.sourceGroup.toLowerCase());
        if (!category) {
            const categoryIdSeed = channel.sourceGroup.toLowerCase() === 'uncategorized' ? 'live-tv-uncategorized' : `live-tv-category|${channel.sourceGroup.toLowerCase()}`;
            category = { id: makeId(categoryIdSeed), name: channel.sourceGroup, visible: true, order: groups.length };
            groups.push(category);
        }
        channel.categoryId = category.id;
    }
    return { channels, categories: groups };
};

const applyDeletedCategories = (parsed, deletedIds = [], existingCategories = []) => {
    const deleted = new Set(deletedIds);
    const uncategorizedName = 'uncategorized';
    const existingFallback = existingCategories.find(category => String(category.name || '').trim().toLowerCase() === uncategorizedName);
    const sourceFallback = parsed.categories.find(category => String(category.name || '').trim().toLowerCase() === uncategorizedName);
    const movedCategoryIds = new Set();
    const needsFallback = parsed.categories.some(category => deleted.has(category.id) || String(category.name || '').trim().toLowerCase() === uncategorizedName);
    if (!needsFallback) return parsed;

    const fallback = existingFallback || sourceFallback || {
        id: makeId('live-tv-uncategorized'), name: 'Uncategorized', visible: true, order: parsed.categories.length
    };
    parsed.categories = parsed.categories.filter(category => {
        if (deleted.has(category.id) || String(category.name || '').trim().toLowerCase() === uncategorizedName) {
            movedCategoryIds.add(category.id);
            return false;
        }
        return true;
    });
    parsed.categories.push({ ...fallback, order: parsed.categories.length });
    parsed.channels = parsed.channels.map(channel => deleted.has(channel.categoryId) || movedCategoryIds.has(channel.categoryId)
        ? { ...channel, categoryId: fallback.id }
        : channel);
    return parsed;
};

const safeLogo = (value) => {
    try { const url = new URL(String(value || '')); return ['http:', 'https:'].includes(url.protocol) ? url.toString() : ''; } catch { return ''; }
};

const mergeRefreshedPlaylist = (previous, parsed) => {
    const oldChannels = new Map((previous?.channels || []).map(channel => [channel.id, channel]));
    const fallbackSignature = channel => [channel.name, channel.language, channel.sourceGroup]
        .map(value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ')).join('|');
    const oldSignatureCounts = new Map();
    const parsedSignatureCounts = new Map();
    for (const channel of previous?.channels || []) if (!channel.tvgId) oldSignatureCounts.set(fallbackSignature(channel), (oldSignatureCounts.get(fallbackSignature(channel)) || 0) + 1);
    for (const channel of parsed.channels) if (!channel.tvgId) parsedSignatureCounts.set(fallbackSignature(channel), (parsedSignatureCounts.get(fallbackSignature(channel)) || 0) + 1);
    const matchedOldIds = new Set();
    const oldCategoriesByName = new Map((previous?.categories || []).map(category => [String(category.sourceName || category.name).toLowerCase(), category]));
    const categoryMap = new Map();
    const categories = parsed.categories.map(category => {
        const old = oldCategoriesByName.get(category.name.toLowerCase());
        const next = old ? { ...old, sourceName: category.name } : { ...category, sourceName: category.name };
        categoryMap.set(category.id, next.id);
        return next;
    });
    const channels = parsed.channels.map(channel => {
        let old = oldChannels.get(channel.id);
        if (!old && !channel.tvgId) {
            const signature = fallbackSignature(channel);
            if (oldSignatureCounts.get(signature) === 1 && parsedSignatureCounts.get(signature) === 1) {
                old = (previous?.channels || []).find(item => !item.tvgId && !matchedOldIds.has(item.id) && fallbackSignature(item) === signature);
            }
        }
        if (!old) return { ...channel, categoryId: categoryMap.get(channel.categoryId), missingFromPlaylist: false };
        matchedOldIds.add(old.id);
        return { ...channel, ...old, id: old.id, sources: channel.sources, name: channel.name, sourceGroup: channel.sourceGroup, contentType: channel.contentType, categoryId: old.categoryId || categoryMap.get(channel.categoryId), missingFromPlaylist: false };
    });
    const missingChannels = (previous?.channels || []).filter(channel => !matchedOldIds.has(channel.id)).map(channel => ({ ...channel, missingFromPlaylist: true }));
    const missingCategoryIds = new Set(missingChannels.map(channel => channel.categoryId));
    for (const category of previous?.categories || []) if (missingCategoryIds.has(category.id) && !categories.some(item => item.id === category.id)) categories.push(category);
    return { categories, channels: [...channels, ...missingChannels] };
};

module.exports = { parseM3u, makeId, safeLogo, mergeRefreshedPlaylist, applyDeletedCategories, classifyPlaylistContent, publicM3uConfig };
