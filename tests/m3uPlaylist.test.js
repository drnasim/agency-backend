const test = require('node:test');
const assert = require('node:assert/strict');
const { parseM3u, mergeRefreshedPlaylist, applyDeletedCategories, publicM3uConfig } = require('../utils/m3uPlaylist');
const { inferStreamType } = require('../utils/liveTvStreams');

test('parses standard M3U fields and keeps categories, logos, language, and alternative sources', () => {
    const input = [
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="news.one" tvg-name="News One" tvg-logo="https://img.example/logo.png" group-title="News, World" tvg-language="English",News One HD',
        'https://stream.example/one.m3u8',
        '#EXTINF:-1 tvg-id="news.one" tvg-name="News One" group-title="News, World" tvg-language="English",News One HD backup',
        'https://backup.example/one.m3u8',
        '#EXTINF:-1 tvg-name="No Category",No Category',
        'https://stream.example/uncategorized.ts'
    ].join('\n');

    const parsed = parseM3u(input, 'playlist-a');
    assert.equal(parsed.channels.length, 2);
    assert.equal(parsed.channels[0].name, 'News One HD');
    assert.equal(parsed.channels[0].logo, 'https://img.example/logo.png');
    assert.equal(parsed.channels[0].language, 'English');
    assert.equal(parsed.channels[0].sources.length, 2);
    assert.equal(parsed.categories.find(category => category.id === parsed.channels[0].categoryId).name, 'News, World');
    assert.equal(parsed.categories.find(category => category.id === parsed.channels[1].categoryId).name, 'Uncategorized');
});

test('classifies mixed M3U content from its type metadata and original group titles', () => {
    const input = [
        '#EXTM3U',
        '#EXTINF:-1 group-title="World News",World News',
        'https://stream.example/news.m3u8',
        '#EXTINF:-1 group-title="Hindi Movies",City Lights',
        'https://stream.example/movie.mp4',
        '#EXTINF:-1 tvg-type="series" group-title="OTT Hindi",River Stories',
        'https://stream.example/series.mp4',
        '#EXTINF:-1 tvg-type="tvshow" group-title="Entertainment",Quiz Night',
        'https://stream.example/show.mp4',
        '#EXTINF:-1 tvg-type="series" group-title="TV Shows",Final Contest',
        'https://stream.example/tv-series.mp4',
        '#EXTINF:-1 group-title="FM Radio",Radio One',
        'https://stream.example/radio.mp3',
        '#EXTINF:-1 tvg-type="documentary" group-title="Documentary",Wild Earth',
        'https://stream.example/documentary.mp4',
        '#EXTINF:-1 group-title="Anime",Space Friends',
        'https://stream.example/anime.mp4'
    ].join('\n');

    const parsed = parseM3u(input, 'mixed-content');
    assert.deepEqual(parsed.channels.map(channel => [channel.name, channel.contentType]), [
        ['World News', 'channels'],
        ['City Lights', 'movies'],
        ['River Stories', 'web-series'],
        ['Quiz Night', 'tv-shows'],
        ['Final Contest', 'tv-shows'],
        ['Radio One', 'fm-radio'],
        ['Wild Earth', 'other-documentary'],
        ['Space Friends', 'other-anime']
    ]);
    assert.equal(parsed.channels[1].sourceGroup, 'Hindi Movies');
    assert.equal(parsed.channels[6].sourceGroup, 'Documentary');

    const legacyChannel = { ...parsed.channels[0], sourceGroup: 'TV Shows', contentType: undefined, categoryId: 'renamed-category' };
    const catalog = publicM3uConfig({
        categories: [{ id: 'renamed-category', name: 'My Shows', visible: true, order: 0 }],
        playlists: [{ id: 'mixed-content', name: 'Mixed', channels: [legacyChannel] }]
    });
    assert.equal(catalog.playlists[0].channels[0].sourceGroup, 'TV Shows');
    assert.equal(catalog.playlists[0].channels[0].contentType, 'tv-shows');
});

test('does not merge same-name channels without a provider identifier and rejects credentialed source URLs', () => {
    const parsed = parseM3u([
        '#EXTM3U',
        '#EXTINF:-1 group-title="Sports",Channel',
        'https://one.example/channel.ts',
        '#EXTINF:-1 group-title="Sports",Channel',
        'https://two.example/channel.ts',
        '#EXTINF:-1 group-title="Sports",Private',
        'https://user:password@private.example/channel.ts'
    ].join('\n'), 'playlist-b');

    assert.equal(parsed.channels.length, 2);
    assert.notEqual(parsed.channels[0].id, parsed.channels[1].id);
    assert.equal(parsed.channels.every(channel => channel.sources.every(source => !source.url.includes('password'))), true);
});

test('keeps manual channel settings through refresh when a unique channel URL changes', () => {
    const oldPlaylist = parseM3u('#EXTM3U\n#EXTINF:-1 group-title="News",Evening News\nhttps://old.example/news.ts', 'playlist-c');
    const oldChannel = { ...oldPlaylist.channels[0], displayName: 'My News', logo: 'https://img.example/custom.png', categoryId: 'custom-news' };
    const refreshed = parseM3u('#EXTM3U\n#EXTINF:-1 group-title="News",Evening News\nhttps://new.example/news.ts', 'playlist-c');
    const merged = mergeRefreshedPlaylist({ categories: oldPlaylist.categories, channels: [oldChannel] }, refreshed);

    assert.equal(merged.channels.length, 1);
    assert.equal(merged.channels[0].id, oldChannel.id);
    assert.equal(merged.channels[0].displayName, 'My News');
    assert.equal(merged.channels[0].logo, 'https://img.example/custom.png');
    assert.equal(merged.channels[0].categoryId, 'custom-news');
    assert.equal(merged.channels[0].sources[0].url, 'https://new.example/news.ts');
    assert.equal(merged.channels[0].missingFromPlaylist, false);
});

test('detects HLS and MPEG-TS from response metadata when provider URLs have no extension', () => {
    assert.equal(inferStreamType('http://stream.example/channel/123', 'video/mp2t'), 'mpegts');
    assert.equal(inferStreamType('https://stream.example/channel/123', 'application/vnd.apple.mpegurl'), 'hls');
    assert.equal(inferStreamType('https://stream.example/channel/123', 'application/octet-stream', Uint8Array.from([0x47, 0x00, 0x00])), 'mpegts');
    assert.equal(inferStreamType('https://stream.example/movie.mp4', 'video/mp4'), 'native');
});

test('reuses the saved Uncategorized category when deleted playlist groups are remapped', () => {
    const parsed = parseM3u([
        '#EXTM3U',
        '#EXTINF:-1 group-title="Sports",Sports One',
        'https://stream.example/sports',
        '#EXTINF:-1 group-title="Uncategorized",Unknown One',
        'https://stream.example/unknown'
    ].join('\n'), 'playlist-one');
    const deletedId = parsed.categories.find(category => category.name === 'Sports').id;
    const savedFallback = { id: 'custom-fallback-id', name: 'Uncategorized', visible: true, order: 4, custom: true };

    applyDeletedCategories(parsed, [deletedId], [savedFallback]);

    assert.equal(parsed.categories.filter(category => category.name === 'Uncategorized').length, 1);
    assert.equal(parsed.categories.some(category => category.id === deletedId), false);
    assert.equal(parsed.channels.every(channel => channel.categoryId === savedFallback.id), true);
});

test('preserves renamed categories and manual channel moves when a playlist is refreshed', () => {
    const original = parseM3u('#EXTM3U\n#EXTINF:-1 tvg-id="news.one" group-title="News",News One\nhttps://stream.example/news-old', 'playlist-one');
    const manuallyMovedCategoryId = 'custom-sports-category';
    original.categories[0] = { ...original.categories[0], name: 'News Channels', sourceName: '' };
    original.channels[0] = { ...original.channels[0], categoryId: manuallyMovedCategoryId, displayName: 'My News Name', order: 7 };

    const refreshed = parseM3u('#EXTM3U\n#EXTINF:-1 tvg-id="news.one" group-title="News",News One\nhttps://stream.example/news-new', 'playlist-one');
    const merged = mergeRefreshedPlaylist(original, refreshed);

    assert.equal(merged.channels[0].categoryId, manuallyMovedCategoryId);
    assert.equal(merged.channels[0].displayName, 'My News Name');
    assert.equal(merged.channels[0].order, 7);
});
