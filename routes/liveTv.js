const express = require('express');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const Settings = require('../models/Settings');
const { authenticate } = require('../middleware/authenticate');
const { parseM3u, makeId, mergeRefreshedPlaylist, applyDeletedCategories } = require('../utils/m3uPlaylist');
const { inferStreamType } = require('../utils/liveTvStreams');

const router = express.Router();

const SERVER_2_ORIGIN = 'http://www.tv.iptv24bd.live';
const SERVER_2_REFERER = `${SERVER_2_ORIGIN}/`;
const STREAM_ORIGIN = 'http://51.79.251.252:7171';
const SERVER_2_PROXY_PREFIX = '/api/live-tv/server-2';
const STREAM_PROXY_PREFIX = '/api/live-tv/server-2-stream';
const REQUEST_TIMEOUT_MS = 12000;
const M3U_SETTINGS_TYPE = 'liveTvPlaylists';
const requireLiveTvManager = (req, res, next) => {
  const roles = Array.isArray(req.user?.role) ? req.user.role : [req.user?.role];
  if (!roles.some(role => ['admin', 'super admin', 'superadmin'].includes(String(role || '').trim().toLowerCase()))) {
    return res.status(403).json({ error: 'Admin access is required' });
  }
  return next();
};

const loadM3uSettings = async () => {
  const record = await Settings.findOne({ type: M3U_SETTINGS_TYPE });
  return record?.payments?.[0] || { playlists: [], categories: [] };
};
const saveM3uSettings = async (config) => {
  await Settings.findOneAndUpdate({ type: M3U_SETTINGS_TYPE }, { $set: { payments: [config] } }, { upsert: true, setDefaultsOnInsert: true });
};
const publicM3uConfig = (config) => ({
  categories: (config.categories || []).map(({ id, name, visible, order }) => ({ id, name, visible, order })),
  playlists: (config.playlists || []).map(playlist => ({
    id: playlist.id, name: playlist.name, status: playlist.status || 'working', error: playlist.error || '',
    channelCount: (playlist.channels || []).length,
    channels: (playlist.channels || []).map(({ id, name, displayName, tvgId, tvgName, logo, categoryId, language, enabled, visible, order, missingFromPlaylist, sources }) => ({
      id, name, displayName, tvgId, tvgName, logo, categoryId, language, enabled, visible, order, missingFromPlaylist,
      sourceCount: (sources || []).length,
      sourceIds: (sources || []).map(source => source.id)
    }))
  }))
});
const fetchM3uUrl = async (value) => {
  let url = new URL(String(value || ''));
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname || /(^|\.)(localhost|local|internal)$/i.test(url.hostname)) throw new Error('Use a public HTTP or HTTPS playlist URL without embedded login credentials.');
  let response;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    await assertPublicHost(url);
    response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), headers: { Accept: 'audio/x-mpegurl, application/x-mpegURL, text/plain, */*' } });
    if (response.status < 300 || response.status >= 400) break;
    const location = response.headers.get('location');
    if (!location || redirects === 3) throw new Error('Playlist URL redirected too many times.');
    url = new URL(location, url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Playlist redirects must use public HTTP or HTTPS without login credentials.');
  }
  if (!response.ok) throw new Error(`Playlist request failed (${response.status}).`);
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > 5 * 1024 * 1024) throw new Error('Playlist files must be smaller than 5 MB.');
  return text;
};
const encryptStreamTarget = (value) => {
  const key = crypto.createHash('sha256').update(String(process.env.JWT_SECRET || '')).digest();
  if (!process.env.JWT_SECRET) throw new Error('Stream proxy is not configured.');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const payload = Buffer.from(JSON.stringify({ url: value, exp: Date.now() + 45 * 60 * 1000 }));
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
};
const decryptStreamTarget = (token) => {
  try {
    const bytes = Buffer.from(String(token || ''), 'base64url');
    if (bytes.length < 30) throw new Error();
    const key = crypto.createHash('sha256').update(String(process.env.JWT_SECRET || '')).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const value = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString());
    if (value.exp < Date.now()) throw new Error();
    const url = new URL(value.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
    return url;
  } catch { throw new Error('This playback link has expired or is invalid. Retry the channel.'); }
};
const isPublicAddress = (address) => {
  if (net.isIPv4(address)) {
    const [a,b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51) || (a === 203 && b === 0));
  }
  if (net.isIPv6(address)) {
    const normalized = address.toLowerCase();
    const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicAddress(mapped[1]);
    return normalized !== '::1' && normalized !== '::' && !/^(fc|fd|fe8|fe9|fea|feb)/i.test(normalized) && !/^2001:db8:/i.test(normalized);
  }
  return false;
};
const assertPublicHost = async (url) => {
  if (url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.local')) throw new Error('Private stream hosts are blocked.');
  const addresses = net.isIP(url.hostname) ? [{ address: url.hostname }] : await dns.lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw new Error('Private stream hosts are blocked.');
};
const fetchPublicResponse = async (initialUrl, headers, timeoutMs = 12000, maxRedirects = 4, onController = () => {}) => {
  let url = initialUrl instanceof URL ? initialUrl : new URL(initialUrl);
  let controller;
  let response;
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    await assertPublicHost(url);
    controller = new AbortController();
    onController(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      response = await fetch(url, { headers, redirect: 'manual', signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
    if (response.status < 300 || response.status >= 400) return { response, url, controller };
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    controller.abort();
    if (!location || redirects === maxRedirects) throw new Error('Stream redirected too many times.');
    url = new URL(location, url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Unsafe stream redirect.');
  }
  throw new Error('Stream redirected too many times.');
};
const detectSourceStreamType = async (sourceUrl) => {
  const url = new URL(sourceUrl);
  const pathType = inferStreamType(url);
  if (pathType !== 'native') return pathType;
  let bodyReader;
  let controller;
  try {
    const result = await fetchPublicResponse(url, { Accept: '*/*', Range: 'bytes=0-1023', 'User-Agent': 'Mozilla/5.0' }, 8000, 3);
    controller = result.controller;
    let streamType = inferStreamType(url, result.response.headers.get('content-type'));
    if (streamType === 'native' && result.response.body) {
      bodyReader = result.response.body.getReader();
      const first = await bodyReader.read();
      streamType = inferStreamType(url, result.response.headers.get('content-type'), first.value);
    }
    return streamType;
  } catch {
    return 'native';
  } finally {
    await bodyReader?.cancel().catch(() => {});
    controller?.abort();
  }
};
const rewritePlaylistForProxy = (body, baseUrl) => body.split(/\r?\n/).map(line => {
  const trimmed = line.trim();
  if (!trimmed) return line;
  if (trimmed.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="/api/live-tv/stream?token=${encryptStreamTarget(new URL(uri, baseUrl).toString())}"`);
  return `/api/live-tv/stream?token=${encryptStreamTarget(new URL(trimmed, baseUrl).toString())}`;
}).join('\n');
router.get('/playlists', authenticate, async (req, res) => {
  try { return res.json(publicM3uConfig(await loadM3uSettings())); }
  catch { return res.status(500).json({ error: 'Playlist library is unavailable.' }); }
});
router.get('/playlists/admin', authenticate, requireLiveTvManager, async (req, res) => {
  try { return res.json(await loadM3uSettings()); }
  catch { return res.status(500).json({ error: 'Playlist library is unavailable.' }); }
});
router.post('/playlists/import', authenticate, requireLiveTvManager, express.text({ type: 'text/plain', limit: '5mb' }), async (req, res) => {
  try {
    const name = String(req.get('X-Playlist-Name') || 'Imported playlist').trim().slice(0, 100) || 'Imported playlist';
    const raw = typeof req.body === 'string' ? req.body : '';
    const id = makeId(`${name}|${Date.now()}|${Math.random()}`);
    const parsed = parseM3u(raw, id);
    if (!parsed.channels.length) return res.status(400).json({ error: 'No playable channel entries were found in this M3U file.' });
    const config = await loadM3uSettings();
    applyDeletedCategories(parsed, config.deletedCategoryIds, config.categories);
    const playlist = { id, name, sourceType: 'file', raw, status: 'working', error: '', updatedAt: new Date().toISOString(), ...parsed };
    config.playlists = [...(config.playlists || []), playlist];
    config.categories = mergeCategories(config.categories, parsed.categories);
    await saveM3uSettings(config);
    return res.status(201).json(publicM3uConfig(config));
  } catch (error) { return res.status(400).json({ error: error.message || 'Unable to import this M3U playlist.' }); }
});
router.post('/playlists/url', authenticate, requireLiveTvManager, async (req, res) => {
  try {
    const name = String(req.body?.name || 'Remote playlist').trim().slice(0, 100) || 'Remote playlist';
    const url = String(req.body?.url || '').trim();
    const raw = await fetchM3uUrl(url);
    const id = makeId(`${url}|${Date.now()}|${Math.random()}`);
    const parsed = parseM3u(raw, id);
    if (!parsed.channels.length) return res.status(400).json({ error: 'No playable channel entries were found at this URL.' });
    const config = await loadM3uSettings();
    applyDeletedCategories(parsed, config.deletedCategoryIds, config.categories);
    config.playlists = [...(config.playlists || []), { id, name, sourceType: 'url', sourceUrl: url, raw, status: 'working', error: '', updatedAt: new Date().toISOString(), ...parsed }];
    config.categories = mergeCategories(config.categories, parsed.categories);
    await saveM3uSettings(config);
    return res.status(201).json(publicM3uConfig(config));
  } catch (error) { return res.status(400).json({ error: error.message || 'Unable to load this playlist URL.' }); }
});
const mergeCategories = (all, additions, deletedIds = []) => {
  const result = [...(all || [])];
  const deleted = new Set(deletedIds);
  for (const category of additions || []) if (!deleted.has(category.id) && !result.some(item => item.id === category.id)) result.push(category);
  if (!result.some(item => item.name.toLowerCase() === 'uncategorized')) result.push({ id: makeId('live-tv-uncategorized'), name: 'Uncategorized', visible: true, order: result.length });
  return result.map((item, order) => ({ ...item, order }));
};
router.post('/playlists/:id/refresh', authenticate, requireLiveTvManager, async (req, res) => {
  try {
    const config = await loadM3uSettings();
    const playlist = config.playlists.find(item => item.id === req.params.id);
    if (!playlist) return res.status(404).json({ error: 'Playlist not found.' });
    const raw = playlist.sourceType === 'url' ? await fetchM3uUrl(playlist.sourceUrl) : playlist.raw;
    const parsed = applyDeletedCategories(parseM3u(raw, playlist.id), config.deletedCategoryIds, config.categories);
    if (!parsed.channels.length) throw new Error('No playable channel entries were found. The last good playlist was kept.');
    const merged = mergeRefreshedPlaylist(playlist, parsed);
    Object.assign(playlist, merged, { raw, status: 'working', error: '', updatedAt: new Date().toISOString() });
    config.categories = mergeCategories(config.categories, merged.categories, config.deletedCategoryIds);
    await saveM3uSettings(config);
    return res.json(publicM3uConfig(config));
  } catch (error) {
    try {
      const config = await loadM3uSettings();
      const playlist = config.playlists.find(item => item.id === req.params.id);
      if (playlist) { playlist.status = 'error'; playlist.error = error.message || 'Playlist refresh failed.'; await saveM3uSettings(config); }
    } catch { /* Keep the original refresh failure as the response. */ }
    return res.status(400).json({ error: error.message || 'Playlist refresh failed.' });
  }
});
router.delete('/playlists/:id', authenticate, requireLiveTvManager, async (req, res) => {
  try {
    const config = await loadM3uSettings();
    config.playlists = config.playlists.filter(item => item.id !== req.params.id);
    const active = new Set(config.playlists.flatMap(item => item.categories.map(category => category.id)));
    config.categories = config.categories.filter(item => active.has(item.id) || item.custom);
    await saveM3uSettings(config);
    return res.json(publicM3uConfig(config));
  } catch { return res.status(500).json({ error: 'Unable to remove playlist.' }); }
});
router.put('/playlists/admin', authenticate, requireLiveTvManager, express.text({ type: 'text/plain', limit: '2mb' }), async (req, res) => {
  try {
    const config = await loadM3uSettings();
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body || {};
    const channelChanges = Array.isArray(body.channels) ? body.channels : [];
    const categoryChanges = Array.isArray(body.categories) ? body.categories : [];
    const channelsById = new Map(channelChanges.map(item => [String(item.id), item]));
    for (const playlist of config.playlists) playlist.channels = playlist.channels.map(channel => {
      const edit = channelsById.get(channel.id);
      if (!edit) return channel;
      return { ...channel, displayName: String(edit.displayName || channel.name).trim().slice(0, 200), logo: String(edit.logo || '').slice(0, 2048), categoryId: String(edit.categoryId || channel.categoryId), enabled: edit.enabled !== false, visible: edit.visible !== false, order: Number.isFinite(Number(edit.order)) ? Number(edit.order) : channel.order };
    });
    if (categoryChanges.length) {
      const retainedCategoryIds = new Set(categoryChanges.map(item => String(item.id)));
      const deletedCategoryIds = (config.categories || []).filter(item => !retainedCategoryIds.has(item.id)).map(item => item.id);
      config.deletedCategoryIds = Array.from(new Set([...(config.deletedCategoryIds || []), ...deletedCategoryIds]));
      config.categories = categoryChanges.map((item, order) => ({ id: String(item.id), name: String(item.name || '').trim().slice(0, 120) || 'Uncategorized', visible: item.visible !== false, order, custom: Boolean(item.custom), sourceName: item.sourceName || '' }));
      const categoryIds = new Set(config.categories.map(category => category.id));
      for (const playlist of config.playlists) playlist.categories = (playlist.categories || []).filter(category => categoryIds.has(category.id)).map(category => config.categories.find(item => item.id === category.id));
    }
    await saveM3uSettings(config);
    return res.json(publicM3uConfig(config));
  } catch { return res.status(400).json({ error: 'Unable to save playlist settings.' }); }
});
router.get('/playlists/:playlistId/channels/:channelId/sources/:sourceId', authenticate, async (req, res) => {
  try {
    const config = await loadM3uSettings();
    const playlist = config.playlists.find(item => item.id === req.params.playlistId);
    const channel = playlist?.channels.find(item => item.id === req.params.channelId);
    const category = config.categories.find(item => item.id === channel?.categoryId);
    const source = channel?.sources.find(item => item.id === req.params.sourceId);
    if (!source || channel?.enabled === false || channel?.visible === false || category?.visible === false) return res.status(404).json({ error: 'Channel source is no longer available.' });
    // Source URLs remain server-side; this endpoint is the only route used to resolve one for playback.
    const sourceUrl = new URL(source.url);
    const streamType = await detectSourceStreamType(sourceUrl);
    return res.json({ url: `/api/live-tv/stream?token=${encryptStreamTarget(source.url)}`, streamType });
  } catch { return res.status(500).json({ error: 'Unable to load channel source.' }); }
});
router.get('/stream', async (req, res) => {
  const startedAt = Date.now();
  let upstreamController;
  let response;
  let bytesSent = 0;
  const abortUpstreamOnDisconnect = () => {
    if (!res.writableEnded) upstreamController?.abort();
  };
  res.set({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
    'Cache-Control': 'no-store'
  });
  res.once('close', abortUpstreamOnDisconnect);
  try {
    const target = decryptStreamTarget(req.query.token);
    const headers = { Accept: req.get('Accept') || '*/*', 'User-Agent': req.get('User-Agent') || 'Mozilla/5.0' };
    if (req.get('Range')) headers.Range = req.get('Range');
    const fetched = await fetchPublicResponse(target, headers, 20000, 4, controller => { upstreamController = controller; });
    response = fetched.response;
    upstreamController = fetched.controller;
    const fetchTarget = fetched.url;
    const contentType = response.headers.get('content-type') || '';
    const isHlsPlaylist = /mpegurl/i.test(contentType) || target.pathname.toLowerCase().endsWith('.m3u8');
    res.status(response.status);
    for (const header of ['accept-ranges','content-length','content-range','content-type','etag','last-modified']) {
      if (isHlsPlaylist && header === 'content-length') continue;
      const value = response.headers.get(header);
      if (value) res.set(header, value);
    }
    if (isHlsPlaylist) {
      const textTimeout = setTimeout(() => upstreamController?.abort(), 15000);
      let body;
      try { body = await response.text(); }
      finally { clearTimeout(textTimeout); }
      return res.set('Content-Type', 'application/vnd.apple.mpegurl').send(rewritePlaylistForProxy(body, fetchTarget));
    }
    if (!response.body) return res.send(Buffer.from(await response.arrayBuffer()));
    const meter = new Transform({ transform(chunk, _encoding, callback) { bytesSent += chunk.length; callback(null, chunk); } });
    await pipeline(Readable.fromWeb(response.body), meter, res);
  } catch (error) {
    const timeout = error.name === 'AbortError' || error.name === 'TimeoutError';
    console.warn('Live TV stream proxy failed', JSON.stringify({ status: response?.status || 0, error: error.name || 'Error', code: error.cause?.code || error.code || '', elapsedMs: Date.now() - startedAt, bytesSent }));
    if (res.headersSent) res.destroy();
    else res.status(timeout ? 504 : 502).send(timeout ? 'The stream provider did not respond in time.' : 'The stream provider connection failed. Retry or select another source.');
  } finally {
    res.removeListener('close', abortUpstreamOnDisconnect);
    upstreamController?.abort();
  }
});

const TEXT_CONTENT_TYPES = [
  'text/html',
  'text/css',
  'application/javascript',
  'text/javascript',
  'application/x-javascript'
];

const isTextResponse = (contentType = '') => (
  TEXT_CONTENT_TYPES.some(type => contentType.toLowerCase().includes(type))
);

const isHlsResponse = (contentType = '', pathname = '') => (
  contentType.toLowerCase().includes('mpegurl') || pathname.toLowerCase().endsWith('.m3u8')
);

const buildHeaders = (req, referer = SERVER_2_REFERER) => {
  const headers = {
    'User-Agent': req.get('User-Agent') || 'Mozilla/5.0',
    Accept: req.get('Accept') || '*/*',
    'Accept-Language': req.get('Accept-Language') || 'en-US,en;q=0.9',
    Referer: referer
  };

  const range = req.get('Range');
  if (range) headers.Range = range;

  return headers;
};

const fetchWithTimeout = async (url, req, referer) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    return await fetch(url, {
      headers: buildHeaders(req, referer),
      redirect: 'follow',
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
};

const getTargetUrlFromRequest = (req, proxyPrefix, origin) => {
  const requestUrl = new URL(req.originalUrl, 'https://fortivus.local');
  const targetPath = requestUrl.pathname.slice(proxyPrefix.length) || '/';
  return new URL(`${targetPath}${requestUrl.search}`, origin);
};

const proxyStreamPath = (url) => {
  const upstream = url instanceof URL ? url : new URL(url);
  return `${STREAM_PROXY_PREFIX}${upstream.pathname}${upstream.search}`;
};

const rewriteHtmlOrAsset = (body) => (
  body
    .replaceAll(SERVER_2_ORIGIN, SERVER_2_PROXY_PREFIX)
    .replaceAll(STREAM_ORIGIN, STREAM_PROXY_PREFIX)
    .replace(/((?:src|href|action)=["'])\/(?!\/|api\/live-tv\/)/gi, `$1${SERVER_2_PROXY_PREFIX}/`)
    .replace(/(url\(\s*['"]?)\/(?!\/|api\/live-tv\/)/gi, `$1${SERVER_2_PROXY_PREFIX}/`)
);

const rewriteHlsPlaylist = (body, targetUrl) => (
  body.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();

    if (!trimmed) return line;

    if (trimmed.startsWith('#')) {
      return line.replace(/URI="([^"]+)"/g, (_, uri) => {
        const nextUrl = new URL(uri, targetUrl);
        return nextUrl.origin === STREAM_ORIGIN ? `URI="${proxyStreamPath(nextUrl)}"` : `URI="${uri}"`;
      });
    }

    const nextUrl = new URL(trimmed, targetUrl);
    return nextUrl.origin === STREAM_ORIGIN ? proxyStreamPath(nextUrl) : line;
  }).join('\n')
);

const copyResponseHeaders = (upstreamResponse, res, omitContentLength = false) => {
  const allowedHeaders = [
    'accept-ranges',
    'cache-control',
    'content-length',
    'content-range',
    'content-type',
    'etag',
    'last-modified'
  ];

  allowedHeaders.forEach((header) => {
    if (omitContentLength && header === 'content-length') return;
    const value = upstreamResponse.headers.get(header);
    if (value) res.set(header, value);
  });
};

const sendProxyResponse = async (req, res, targetUrl, options = {}) => {
  try {
    const upstreamResponse = await fetchWithTimeout(targetUrl, req, options.referer);
    const contentType = upstreamResponse.headers.get('content-type') || '';
    const shouldRewriteHls = options.rewriteHls && isHlsResponse(contentType, targetUrl.pathname);
    const shouldRewriteText = options.rewriteText && isTextResponse(contentType);

    if (shouldRewriteHls || shouldRewriteText) {
      const text = await upstreamResponse.text();
      const body = shouldRewriteHls
        ? rewriteHlsPlaylist(text, targetUrl)
        : rewriteHtmlOrAsset(text);

      copyResponseHeaders(upstreamResponse, res, true);
      res.set('Content-Type', contentType || (shouldRewriteHls ? 'application/vnd.apple.mpegurl' : 'text/plain'));
      res.set('Cache-Control', shouldRewriteHls ? 'no-cache' : 'public, max-age=300');
      return res.status(upstreamResponse.status).send(body);
    }

    copyResponseHeaders(upstreamResponse, res);
    res.status(upstreamResponse.status);

    if (!upstreamResponse.body) {
      const buffer = Buffer.from(await upstreamResponse.arrayBuffer());
      return res.send(buffer);
    }

    return Readable.fromWeb(upstreamResponse.body).pipe(res);
  } catch (error) {
    const isTimeout = error.name === 'AbortError';
    return res.status(isTimeout ? 504 : 502).send(
      isTimeout ? 'Live TV server timed out.' : 'Live TV server is temporarily unavailable.'
    );
  }
};

router.get('/server-2', (req, res, next) => {
  if (req.path.endsWith('/')) return next();
  res.redirect(302, `${SERVER_2_PROXY_PREFIX}/`);
});

router.get('/server-2/*', (req, res) => {
  const targetUrl = getTargetUrlFromRequest(req, SERVER_2_PROXY_PREFIX, SERVER_2_ORIGIN);
  return sendProxyResponse(req, res, targetUrl, {
    referer: SERVER_2_REFERER,
    rewriteText: true
  });
});

router.get('/server-2-stream/*', (req, res) => {
  const targetUrl = getTargetUrlFromRequest(req, STREAM_PROXY_PREFIX, STREAM_ORIGIN);
  return sendProxyResponse(req, res, targetUrl, {
    referer: SERVER_2_REFERER,
    rewriteHls: true
  });
});

module.exports = router;
